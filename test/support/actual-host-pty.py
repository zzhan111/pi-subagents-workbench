import fcntl
import json
import os
import pty
import select
import struct
import subprocess
import sys
import termios

identity, transcript, *command = sys.argv[1:]
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 140, 0, 0))
terminal = os.ttyname(slave)
process = subprocess.Popen(command, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
with open(identity, 'w') as output:
    json.dump({'hostPid': process.pid, 'relayPid': os.getpid(), 'terminal': terminal}, output)
try:
    with open(transcript, 'wb') as output:
        while process.poll() is None:
            ready, _, _ = select.select([master, sys.stdin.buffer], [], [], 0.1)
            if master in ready:
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    break
                output.write(chunk)
                output.flush()
            if sys.stdin.buffer in ready:
                chunk = os.read(sys.stdin.fileno(), 65536)
                if chunk:
                    os.write(master, chunk)
                else:
                    process.terminate()
        sys.exit(process.wait(timeout=5))
finally:
    if process.poll() is None:
        process.kill()
        process.wait()
    os.close(master)
