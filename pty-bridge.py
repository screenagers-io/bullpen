#!/usr/bin/env python3
"""PTY bridge for Bullpen's web terminal. Runs a command in a pseudo-terminal and relays bytes.

stdin  <- framed messages from Node:  1 byte type | 4 bytes big-endian length | payload
           type 0: keyboard/paste bytes for the child      type 1: JSON {"cols":N,"rows":N} resize
stdout -> raw bytes the child wrote to the terminal
exit   -> child's exit status (a final line "\\x00exit <code>" is NOT written; Node watches the process)
Only the standard library is used, so any python3 on Linux or macOS will do."""
import fcntl, os, pty, select, signal, struct, sys, termios, json

def set_winsize(fd, cols, rows):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
    except OSError:
        pass

def main():
    if len(sys.argv) < 2:
        sys.stderr.write('usage: pty-bridge.py <command> [args...]\n'); sys.exit(2)
    cols, rows = 120, 36
    pid, fd = pty.fork()
    if pid == 0:
        os.environ.setdefault('TERM', 'xterm-256color')
        os.environ.setdefault('COLORTERM', 'truecolor')
        try:
            os.execvp(sys.argv[1], sys.argv[1:])
        except OSError as e:
            sys.stderr.write(f'cannot start {sys.argv[1]}: {e}\n'); os._exit(127)
    set_winsize(fd, cols, rows)
    os.kill(pid, signal.SIGWINCH)
    stdin_fd = sys.stdin.fileno(); out = sys.stdout.buffer
    inbuf = b''
    alive = True
    while alive:
        try:
            r, _, _ = select.select([fd, stdin_fd], [], [], 1.0)
        except InterruptedError:
            continue
        if fd in r:
            try:
                data = os.read(fd, 65536)
            except OSError:
                data = b''
            if not data:
                break
            out.write(data); out.flush()
        if stdin_fd in r:
            chunk = os.read(stdin_fd, 65536)
            if not chunk:
                break  # Node closed the pipe: tear the session down
            inbuf += chunk
            while len(inbuf) >= 5:
                kind = inbuf[0]; n = struct.unpack('>I', inbuf[1:5])[0]
                if len(inbuf) < 5 + n:
                    break
                payload = inbuf[5:5 + n]; inbuf = inbuf[5 + n:]
                if kind == 0:
                    off = 0
                    while off < len(payload):
                        try:
                            off += os.write(fd, payload[off:])
                        except OSError:
                            alive = False; break
                elif kind == 1:
                    try:
                        j = json.loads(payload.decode('utf8')); set_winsize(fd, int(j['cols']), int(j['rows'])); os.kill(pid, signal.SIGWINCH)
                    except Exception:
                        pass
        # reap if the child is gone
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            # drain whatever is left
            try:
                while True:
                    data = os.read(fd, 65536)
                    if not data: break
                    out.write(data); out.flush()
            except OSError:
                pass
            code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status)
            sys.exit(code)
    # Node went away or the child stopped talking: hang up, then insist.
    import time
    for sig, wait in ((signal.SIGHUP, 1.5), (signal.SIGTERM, 1.5), (signal.SIGKILL, 1.0)):
        try:
            os.kill(pid, sig)
        except OSError:
            break
        deadline = time.time() + wait
        while time.time() < deadline:
            try:
                wpid, status = os.waitpid(pid, os.WNOHANG)
            except ChildProcessError:
                sys.exit(0)
            if wpid == pid:
                sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status))
            time.sleep(0.05)
    sys.exit(0)

if __name__ == '__main__':
    main()
