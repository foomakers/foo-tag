#!/usr/bin/python3
"""Authenticate Unix peers for private Claude terminals and Codex credential handoffs."""
import array
import os
import re
import select
import signal
import socket
import stat
import struct
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path("/run/foo-tag-personal/members")
COORDINATES = r"[A-Za-z0-9_.:-]{1,128} [A-Za-z0-9_.:-]{1,128} [a-f0-9]{64}"
NONCE = rb"[A-Za-z0-9_-]{43}"
HOST_ID = rb"urn:uuid:[0-9a-fA-F-]{36}"
MAX_TRANSFER = 65536


def identity(connection, uid):
    _, peer_uid, _ = struct.unpack("3i", connection.getsockopt(
        socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")
    ))
    if not uid or peer_uid != uid:
        raise ValueError("private peer refused")


def terminal(fd, uid, make_private=False):
    info = os.fstat(fd)
    if not os.isatty(fd) or not stat.S_ISCHR(info.st_mode) or info.st_uid != uid:
        raise ValueError("private terminal refused")
    if make_private:
        # OpenSSH can allocate a group-writable PTY. Seal it before lending the descriptor.
        os.fchmod(fd, 0o600)
    elif info.st_mode & 0o077:
        raise ValueError("private terminal refused")
    return info.st_dev, info.st_ino, info.st_rdev


def directory(uid, gid):
    path = ROOT / str(uid)
    info = path.lstat()
    if (
        path.resolve() != path or not stat.S_ISDIR(info.st_mode) or
        info.st_uid != uid or info.st_gid != gid or stat.S_IMODE(info.st_mode) != 0o2710
    ):
        raise ValueError("private terminal directory refused")
    for ancestor in path.parents:
        info = ancestor.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError("private terminal ancestry refused")
    return path


def login_socket(uid, gid, coordinates):
    # Use a short pathname and verify the full coordinates in the descriptor offer.
    return directory(uid, gid) / ("login-" + coordinates.rsplit(" ", 1)[1][:40])


def codex_socket(uid, gid, coordinates):
    return directory(uid, gid) / ("codex-" + coordinates.rsplit(" ", 1)[1][:40])


def codex_challenge(connection, broker_uid, coordinates):
    identity(connection, broker_uid)
    connection.settimeout(300)
    request = connection.recv(512)
    prefix = coordinates.encode("ascii") + b" "
    challenge = request[len(prefix):]
    if not request.startswith(prefix) or not re.fullmatch(NONCE + b" " + HOST_ID, challenge):
        raise ValueError("private transfer coordinates refused")
    return challenge


def member_codex(broker_uid, uid, coordinates):
    if any(os.isatty(fd) for fd in (0, 1, 2)):
        raise ValueError("private transfer requires SSH without a terminal")
    signal.alarm(305)
    path = codex_socket(uid, (ROOT / str(uid)).lstat().st_gid, coordinates)
    with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as listener:
        os.umask(0o077)
        listener.bind(str(path))
        try:
            path.chmod(0o660)
            listener.listen(1)
            listener.settimeout(300)
            connection, _ = listener.accept()
            with connection:
                challenge = codex_challenge(connection, broker_uid, coordinates)
                sys.stdout.buffer.write(challenge + b"\n")
                sys.stdout.buffer.flush()
                data = sys.stdin.buffer.read(MAX_TRANSFER + 1)
                if not data or len(data) > MAX_TRANSFER or b"\n" in data or b"\r" in data:
                    raise ValueError("private transfer refused")
                connection.sendall(data)
                if connection.recv(2) != b"1":
                    raise ValueError("private transfer refused")
        finally:
            path.unlink(missing_ok=True)


def member(broker_uid):
    uid = os.getuid()
    if uid == 0 or broker_uid == uid:
        raise ValueError("private member refused")
    command = os.environ.get("SSH_ORIGINAL_COMMAND", "")
    if re.fullmatch("codex " + COORDINATES, command):
        return member_codex(broker_uid, uid, command.removeprefix("codex "))
    if not re.fullmatch("claude " + COORDINATES, command):
        raise ValueError("private member command refused")
    terminal(0, uid, make_private=True)
    if len({terminal(fd, uid) for fd in (0, 1, 2)}) != 1:
        raise ValueError("private terminal refused")
    coordinates = command.removeprefix("claude ")
    path = login_socket(uid, (ROOT / str(uid)).lstat().st_gid, coordinates)
    expires = time.monotonic() + 300
    with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as listener:
        os.umask(0o077)
        listener.bind(str(path))
        try:
            path.chmod(0o660)
            listener.listen(1)
            listener.settimeout(300)
            print("Waiting for your Claude Code turn. Complete sign-in here.", flush=True)
            connection, _ = listener.accept()
            with connection:
                identity(connection, broker_uid)
                connection.sendmsg([coordinates.encode("ascii")], [
                    (socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [0]))
                ])
                connection.settimeout(max(1, expires - time.monotonic()))
                if connection.recv(1):
                    raise ValueError("private terminal protocol refused")
        finally:
            path.unlink(missing_ok=True)


def connect_member(connection, uid, path):
    end = time.monotonic() + 300
    while time.monotonic() < end:
        try:
            connection.connect(str(path))
            identity(connection, uid)
            return
        except (FileNotFoundError, ConnectionRefusedError):
            time.sleep(0.25)
    raise TimeoutError("private terminal unavailable")


def receive_terminal(connection, uid, coordinates):
    connection.settimeout(5)
    size = array.array("i").itemsize
    data, ancillary, flags, _ = connection.recvmsg(
        len(coordinates), socket.CMSG_SPACE(size), socket.MSG_CMSG_CLOEXEC
    )
    descriptors = array.array("i")
    for level, kind, payload in ancillary:
        if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
            descriptors.frombytes(payload[:len(payload) - (len(payload) % size)])
    accepted = False
    try:
        if flags & (socket.MSG_CTRUNC | socket.MSG_TRUNC) or data != coordinates or len(descriptors) != 1:
            raise ValueError("private terminal offer refused")
        fd = descriptors[0]
        terminal(fd, uid)
        if not os.readlink(f"/proc/self/fd/{fd}").startswith("/dev/pts/"):
            raise ValueError("private SSH terminal refused")
        accepted = True
        return fd
    finally:
        if not accepted:
            for fd in descriptors:
                os.close(fd)


def attach(connection, fd, container):
    args = ["/usr/bin/docker", "--host", "unix:///var/run/docker.sock", "start", "-ai", container]
    with subprocess.Popen(args, stdin=fd, stdout=fd, stderr=fd) as child:
        try:
            while child.poll() is None:
                if select.select([connection], [], [], 0.2)[0]:
                    return 1
            return child.returncode
        finally:
            if child.poll() is None:
                child.kill()


def broker(container, uid, gid, team, channel, run):
    coordinates = " ".join((team, channel, run))
    if (
        not os.getuid() or os.getuid() == uid or gid != os.getgid() or
        not re.fullmatch("[a-f0-9]{64}", container) or not re.fullmatch(COORDINATES, coordinates)
    ):
        raise ValueError("private login refused")
    with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as connection:
        connect_member(connection, uid, login_socket(uid, gid, coordinates))
        fd = receive_terminal(connection, uid, coordinates.encode("ascii"))
        try:
            return attach(connection, fd, container)
        finally:
            os.close(fd)


def broker_codex(challenge, uid, gid, team, channel, run):
    coordinates = " ".join((team, channel, run))
    challenge = challenge.encode("ascii")
    if (
        not os.getuid() or os.getuid() == uid or gid != os.getgid() or
        not re.fullmatch(NONCE + b" " + HOST_ID, challenge) or not re.fullmatch(COORDINATES, coordinates)
    ):
        raise ValueError("private transfer refused")
    signal.alarm(305)
    with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as connection:
        connect_member(connection, uid, codex_socket(uid, gid, coordinates))
        connection.settimeout(300)
        connection.sendall(coordinates.encode("ascii") + b" " + challenge)
        data = connection.recv(MAX_TRANSFER + 1)
        if not data or len(data) > MAX_TRANSFER or b"\n" in data or b"\r" in data:
            raise ValueError("private transfer refused")
        sys.stdout.buffer.write(data + b"\n")
        sys.stdout.buffer.flush()
        if sys.stdin.buffer.read(2) != b"1":
            raise ValueError("private transfer refused")
        connection.sendall(b"1")


def stop(_signal, _frame):
    raise InterruptedError("private terminal closed")


if __name__ == "__main__":
    for name in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT, signal.SIGALRM):
        signal.signal(name, stop)
    try:
        if len(sys.argv) == 3 and sys.argv[1] == "member":
            member(int(sys.argv[2]))
        elif len(sys.argv) == 8 and sys.argv[1] == "broker":
            sys.exit(broker(sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), *sys.argv[5:]))
        elif len(sys.argv) == 8 and sys.argv[1] == "broker-codex":
            broker_codex(sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), *sys.argv[5:])
        else:
            sys.exit(2)
    except (OSError, ValueError):
        sys.exit(1)
