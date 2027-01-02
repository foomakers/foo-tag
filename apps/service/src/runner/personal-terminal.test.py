"""Exercise the production receiver with a synthetic SSH PTY and Unix descriptor offer."""
import array
import os
import pty
import runpy
import socket
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

helper = runpy.run_path(sys.argv.pop(1) if len(sys.argv) > 1 else
                       str(Path(__file__).with_name("personal-terminal.py")))
receive_terminal = helper["receive_terminal"]
login_socket = helper["login_socket"]
codex_challenge = helper["codex_challenge"]
RUN = "a" * 64
OTHER_RUN = "b" * 64
SAME_SOCKET_PREFIX = "a" * 40 + "b" * 24


class RunBoundTerminalTest(unittest.TestCase):
    def setUp(self):
        self.master, self.slave = pty.openpty()
        self.addCleanup(os.close, self.master)
        self.addCleanup(os.close, self.slave)
        os.fchmod(self.slave, 0o600)
        self.member, self.broker = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        self.addCleanup(self.member.close)
        self.addCleanup(self.broker.close)

    def offer(self, run):
        self.member.sendmsg([f"T01 C01 {run}".encode("ascii")], [
            (socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [self.slave])),
        ])

    def receive(self):
        return receive_terminal(self.broker, os.getuid(), f"T01 C01 {RUN}".encode("ascii"))

    def test_matching_run_receives_the_members_private_pty(self):
        self.offer(RUN)
        fd = self.receive()
        self.addCleanup(os.close, fd)
        self.assertTrue(os.path.samestat(os.fstat(fd), os.fstat(self.slave)))

    def test_another_pending_run_for_the_same_member_has_a_different_socket(self):
        with patch.dict(login_socket.__globals__, directory=lambda uid, gid: Path("/members/42")):
            self.assertNotEqual(
                login_socket(42, 42, f"T01 C01 {RUN}"),
                login_socket(42, 42, f"T01 C01 {OTHER_RUN}"),
            )

    def test_an_offer_for_another_run_is_refused_even_at_the_same_socket(self):
        self.offer(SAME_SOCKET_PREFIX)
        with self.assertRaisesRegex(ValueError, "private terminal offer refused"):
            fd = self.receive()
            os.close(fd)


class RunBoundCodexTest(unittest.TestCase):
    challenge = b"a" * 43 + b" " + b"b" * 43 + b" urn:uuid:59f94532-51f3-4e0d-8956-e8bc7df2f0e7"

    def check_challenge(self, offered_run, uid, challenge=None):
        member, broker = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with member, broker:
            broker.sendall(f"T01 C01 {offered_run} ".encode("ascii") + (challenge or self.challenge))
            return codex_challenge(member, uid, f"T01 C01 {RUN}")

    @unittest.skipIf(os.getuid() == 0, "credential offer requires a nonroot broker peer")
    def test_codex_challenge_requires_exact_run_and_authenticated_broker(self):
        self.assertEqual(self.check_challenge(RUN, os.getuid()), self.challenge)
        with self.assertRaisesRegex(ValueError, "private transfer coordinates refused"):
            self.check_challenge(SAME_SOCKET_PREFIX, os.getuid())

    @unittest.skipIf(os.getuid() == 0, "authorization code requires a nonroot broker peer")
    def test_codex_challenge_requires_pkce(self):
        nonce, _, host = self.challenge.split()
        with self.assertRaisesRegex(ValueError, "private transfer coordinates refused"):
            self.check_challenge(RUN, os.getuid(), nonce + b" " + host)

    def test_codex_challenge_rejects_wrong_peer_uid(self):
        with self.assertRaisesRegex(ValueError, "private peer refused"):
            self.check_challenge(RUN, os.getuid() + 1)


if __name__ == "__main__":
    unittest.main()
