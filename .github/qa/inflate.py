import os
import resource
import socket
import sys
import time

want, stop_file, ready_file = int(sys.argv[1]), sys.argv[2], sys.argv[3]
_, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
resource.setrlimit(resource.RLIMIT_NOFILE, (hard, hard))
held = []
ip = 2
port = 10000
while len(held) < want:
    s = socket.socket()
    try:
        s.bind((f"127.0.0.{ip}", port))
        s.listen(1)
        held.append(s)
    except Exception:
        s.close()
        if len(held) + 64 >= hard:
            break
    port += 1
    if port > 60000:
        port = 10000
        ip += 1
        if ip > 250:
            break
with open(ready_file, "w") as f:
    f.write(str(len(held)))
while not os.path.exists(stop_file):
    time.sleep(0.1)
