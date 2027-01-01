"""Answer from the last read at once, read again in the background (issue 108: Calendar took seconds to open).

The source apps read Google and Microsoft (often through Composio) and can take seconds per call. The owner's page
asks for its window on every open; waiting for those reads held the whole page. Kept: the last answer per key, in
memory on this box only. A fresh answer (younger than `ttl`) is returned as is; an older one (up to `stale` seconds) is
returned at once marked stale while one background read replaces it; `wait=True` joins that read (or reads now).
`clear()` (the owner changed something) drops every kept answer, and a read that started before it is not kept.
"""
from __future__ import annotations

import threading
import time
from concurrent.futures import Future


class Fresh:
    def __init__(self, ttl, stale=7 * 86400, clock=time.time):
        self.ttl, self.stale, self.clock = ttl, stale, clock
        self.lock = threading.Lock()
        self.kept = {}      # key -> (time, value)
        self.running = {}   # key -> Future of the read in progress
        self.gen = 0

    def get(self, key, read, wait=True):
        """(value, stale). read() makes a new value; wait=False may answer from an older one (stale=True)."""
        with self.lock:
            hit = self.kept.get(key)
            age = self.clock() - hit[0] if hit else float('inf')
            if hit and age < self.ttl:
                return hit[1], False
            future, started = self.running.get(key), False
            if future is None:
                future, started = Future(), True
                self.running[key] = future
            gen = self.gen
        if started:
            if hit and age < self.stale and not wait:
                threading.Thread(target=self._read, args=(key, read, future, gen), daemon=True).start()
                return hit[1], True
            self._read(key, read, future, gen)
        elif hit and age < self.stale and not wait:
            return hit[1], True
        return future.result(), False

    def peek(self, key):
        """The kept answer as it is, None when there is none (or it is too old to show)."""
        with self.lock:
            hit = self.kept.get(key)
            return hit[1] if hit and self.clock() - hit[0] < self.stale else None

    def age(self):
        """Something new was seen: each kept answer still shows at once, but is read again on the next ask."""
        with self.lock:
            old = self.clock() - self.ttl
            self.kept = {k: (min(at, old), v) for k, (at, v) in self.kept.items()}

    def _read(self, key, read, future, gen):
        try:
            value = read()
        except BaseException as exc:  # handed to every caller waiting on this read
            with self.lock:
                if self.running.get(key) is future:
                    del self.running[key]
            future.set_exception(exc)
            return
        with self.lock:
            if self.running.get(key) is future:
                del self.running[key]
            if gen == self.gen:
                now = self.clock()
                self.kept = {k: v for k, v in self.kept.items() if now - v[0] < self.stale}
                self.kept[key] = (now, value)
        future.set_result(value)

    def clear(self):
        with self.lock:
            self.kept.clear()
            self.running.clear()  # a read already under way finishes for its own callers but is not kept
            self.gen += 1
