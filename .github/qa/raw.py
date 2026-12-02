import socket
import sys

# Send one request line on a raw socket and report how many bytes came back.
family, port, state_file, path = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4]
with open(state_file) as f:
    state = f.read().strip()
target = path.replace("STATE", state)
if family == "6":
    s = socket.socket(socket.AF_INET6)
    s.settimeout(5)
    s.connect(("::ffff:127.0.0.1", port))
else:
    s = socket.socket()
    s.settimeout(5)
    s.connect(("127.0.0.1", port))
got = b""
try:
    s.sendall(f"GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n".encode())
    while True:
        chunk = s.recv(4096)
        if not chunk:
            break
        got += chunk
except Exception:
    pass
print(len(got))
