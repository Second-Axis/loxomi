"""A tiny terminal emulator: replay the escape stream and report what a user
would actually SEE. Asserting on the raw byte stream is what let painted-over
output pass as working."""
import re
class Screen:
    def __init__(self, rows, cols):
        self.rows, self.cols = rows, cols
        self.buf = [[" "]*cols for _ in range(rows)]
        self.r, self.c = 0, 0
        self.top, self.bot = 0, rows-1   # scroll region
        self.saved = (0,0)
        self._tail = ""   # partial escape sequence awaiting more bytes
    def _scroll(self):
        del self.buf[self.top]
        self.buf.insert(self.bot, [" "]*self.cols)
    def feed(self, data):
        # A pty read can split an escape sequence across chunks; replaying the
        # halves separately turns "\x1b[25;1H" into literal text and corrupts
        # every later assertion. Buffer an unterminated trailing escape.
        data = self._tail + data
        self._tail = ""
        m = re.search(r"\x1b(\[[0-9;?]*)?$", data)
        if m and m.start() > 0 or (m and m.group(0) != data):
            self._tail = m.group(0)
            data = data[:m.start()]
        elif m:
            self._tail = data
            data = ""
        i = 0
        while i < len(data):
            ch = data[i]
            if ch == "\x1b":
                m = re.match(r"\x1b\[([0-9;?]*)([A-Za-z])", data[i:])
                if m:
                    args = [int(x) for x in m.group(1).split(";") if x.isdigit()]
                    cmd = m.group(2)
                    if cmd == "H":
                        self.r = (args[0]-1 if args else 0); self.c = (args[1]-1 if len(args)>1 else 0)
                    elif cmd == "A": self.r = max(self.top, self.r-(args[0] if args else 1))
                    elif cmd == "B": self.r = min(self.bot, self.r+(args[0] if args else 1))
                    elif cmd == "C": self.c = min(self.cols-1, self.c+(args[0] if args else 1))
                    elif cmd == "D": self.c = max(0, self.c-(args[0] if args else 1))
                    elif cmd == "K":
                        n = args[0] if args else 0
                        if n == 2: self.buf[self.r] = [" "]*self.cols
                        else:
                            for x in range(self.c, self.cols): self.buf[self.r][x] = " "
                    elif cmd == "J":
                        n = args[0] if args else 0
                        if n == 0:
                            for x in range(self.c, self.cols): self.buf[self.r][x] = " "
                            for y in range(self.r+1, self.rows): self.buf[y] = [" "]*self.cols
                    elif cmd == "S":
                        for _ in range(args[0] if args else 1): self._scroll()
                    elif cmd == "T":
                        for _ in range(args[0] if args else 1):
                            del self.buf[self.bot]; self.buf.insert(self.top, [" "]*self.cols)
                    elif cmd == "r":
                        self.top = (args[0]-1) if args else 0
                        self.bot = (args[1]-1) if len(args)>1 else self.rows-1
                        self.r, self.c = self.top, 0
                    i += m.end(); continue
                if data[i:i+2] == "\x1b7": self.saved = (self.r, self.c); i += 2; continue
                if data[i:i+2] == "\x1b8": self.r, self.c = self.saved; i += 2; continue
                i += 1; continue
            if ch == "\r": self.c = 0; i += 1; continue
            if ch == "\n":
                if self.r == self.bot: self._scroll()
                else: self.r = min(self.rows-1, self.r+1)
                i += 1; continue
            if self.c < self.cols and 0 <= self.r < self.rows:
                self.buf[self.r][self.c] = ch
                self.c += 1
            i += 1
    def text(self): return "\n".join("".join(row).rstrip() for row in self.buf)
