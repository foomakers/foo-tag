"""Offline fixture driver only: exercise real PTY bytes, not provider credentials."""
import errno
import os
import pty
import select
import signal
import sys
import time

pid, fd = pty.fork()
if pid == 0:
    os.chmod(os.ttyname(0), 0o600)
    os.execv(sys.argv[1], sys.argv[1:])

prompt = b"synthetic-native-consent? "
remaining = b""
count = 0
deadline = time.monotonic() + 120
try:
    while True:
        if time.monotonic() >= deadline:
            raise TimeoutError("synthetic PTY probe timed out")
        if not select.select([fd], [], [], 1)[0]:
            continue
        try:
            data = os.read(fd, 4096)
        except OSError as exc:
            if exc.errno == errno.EIO:
                break
            raise
        if not data:
            break
        # These bytes come exclusively from the disposable synthetic fixture.
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()
        remaining += data
        while prompt in remaining:
            remaining = remaining.split(prompt, 1)[1]
            os.write(fd, b"offline-consent\n")
            count += 1
        remaining = remaining[-len(prompt):]
    _, status = os.waitpid(pid, 0)
    expected_exit = int(os.environ.get("FOOTAG_OFFLINE_EXIT_CODE", "0"))
    expected_inputs = int(os.environ.get("FOOTAG_OFFLINE_INPUT_COUNT", "3"))
    if os.waitstatus_to_exitcode(status) != expected_exit or count != expected_inputs:
        raise RuntimeError(f"synthetic PTY proof failed: exit={status}, inputs={count}")
    print(f"Verified {count} direct synthetic input responses through actual PTY")
except BaseException:
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    raise
finally:
    os.close(fd)
