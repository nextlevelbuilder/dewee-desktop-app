import os
import resource
import socket
import sys
import time

want, stop_file, ready_file = int(sys.argv[1]), sys.argv[2], sys.argv[3]
_, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
resource.setrlimit(resource.RLIMIT_NOFILE, (hard, hard))
held = []
for i in range(want):
    s = socket.socket()
    try:
        s.bind(("127.0.0.2", 10000 + i))
        s.listen(1)
        held.append(s)
    except Exception:
        s.close()
        break
with open(ready_file, "w") as f:
    f.write(str(len(held)))
while not os.path.exists(stop_file):
    time.sleep(0.1)
