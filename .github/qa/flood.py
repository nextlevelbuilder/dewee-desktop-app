import os
import socket
import struct
import sys
import threading
import time

port_file, stop_file = sys.argv[1], sys.argv[2]
port = [0]
counts = []


def refresh():
    while not os.path.exists(stop_file):
        try:
            with open(port_file) as f:
                port[0] = int(f.read().strip())
        except Exception:
            pass
        time.sleep(0.02)


def flood():
    made = 0
    held = []
    while not os.path.exists(stop_file):
        p = port[0]
        if not p:
            time.sleep(0.01)
            continue
        s = socket.socket()
        s.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
        try:
            s.connect(("127.0.0.1", p))
            made += 1
            held.append(s)
        except Exception:
            s.close()
        while len(held) > 8:
            held.pop(0).close()
    for s in held:
        s.close()
    counts.append(made)


threading.Thread(target=refresh, daemon=True).start()
threads = [threading.Thread(target=flood) for _ in range(4)]
for t in threads:
    t.start()
for t in threads:
    t.join()
print(f"connections made: {sum(counts)}")
