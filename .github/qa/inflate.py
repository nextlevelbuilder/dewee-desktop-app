import os
import resource
import socket
import sys
import time

# Hold `want` listening sockets on 127.0.0.<first_ip> upwards, then wait for the stop file.
want, stop_file, ready_file, first_ip = int(sys.argv[1]), sys.argv[2], sys.argv[3], int(sys.argv[4])
_, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
resource.setrlimit(resource.RLIMIT_NOFILE, (hard, hard))
held = []
ip, port = first_ip, 10000
while len(held) < want and ip <= 250:
    try:
        s = socket.socket()
    except OSError:
        break
    try:
        s.bind((f"127.0.0.{ip}", port))
        s.listen(1)
        held.append(s)
    except OSError:
        s.close()
    port += 1
    if port > 60000:
        port, ip = 10000, ip + 1
with open(ready_file, "w") as f:
    f.write(str(len(held)))
while not os.path.exists(stop_file):
    time.sleep(0.1)
