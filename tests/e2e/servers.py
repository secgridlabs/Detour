"""Local stand-ins for an intercepting proxy, used by the end-to-end tests.

Every server records what it received so tests can assert where a request went.
None of them reach the internet: the HTTP proxy answers absolute-URL requests
itself, and the SOCKS5 proxy speaks HTTP on the tunnel it accepts.
"""

import base64
import socket
import socketserver
import struct
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class _Recording:
    def __init__(self):
        self.records = []
        self._lock = threading.Lock()

    def record(self, entry):
        with self._lock:
            self.records.append(entry)

    def seen(self, needle):
        with self._lock:
            return any(needle in entry for entry in self.records)

    def clear(self):
        with self._lock:
            self.records.clear()


class HttpProxy(_Recording):
    """HTTP proxy that records requests and answers them itself.

    With credentials set it demands Basic proxy auth (407) first.
    """

    def __init__(self, port, name, username=None, password=None):
        super().__init__()
        self.port = port
        self.name = name
        expected = None
        if username is not None:
            expected = "Basic " + base64.b64encode(f"{username}:{password}".encode()).decode()
        proxy = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def _authorised(self):
                if expected is None:
                    return True
                if self.headers.get("Proxy-Authorization") == expected:
                    return True
                proxy.record(f"407 {self.command} {self.path}")
                self.send_response(407)
                self.send_header("Proxy-Authenticate", 'Basic realm="detour-test"')
                self.send_header("Content-Length", "0")
                self.end_headers()
                return False

            def _answer(self):
                if not self._authorised():
                    return
                proxy.record(f"{self.command} {self.path}")
                body = f"PROXIED via {proxy.name}: {self.command} {self.path}".encode()
                self.send_response(200)
                self.send_header("Content-Type", "text/plain")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(body)

            do_GET = do_POST = do_HEAD = _answer

            def do_CONNECT(self):
                if not self._authorised():
                    return
                proxy.record(f"CONNECT {self.path}")
                # Accept the tunnel, then hang up: enough to prove HTTPS was routed here.
                self.send_response(200, "Connection established")
                self.end_headers()
                self.close_connection = True

        self.server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
        self.server.daemon_threads = True

    def start(self):
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def stop(self):
        self.server.shutdown()
        self.server.server_close()


class DirectServer(_Recording):
    """Plain web server reached without a proxy. Listens on all interfaces."""

    def __init__(self, port):
        super().__init__()
        recorder = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                recorder.record(f"GET {self.path}")
                body = f"DIRECT {self.path}".encode()
                self.send_response(200)
                self.send_header("Content-Type", "text/plain")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = ThreadingHTTPServer(("0.0.0.0", port), Handler)
        self.server.daemon_threads = True

    def start(self):
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def stop(self):
        self.server.shutdown()
        self.server.server_close()


class Socks5Proxy(_Recording):
    """SOCKS5 server with username/password auth (RFC 1929).

    It records the requested destination (a domain name proves the browser let
    the proxy resolve DNS) and then answers HTTP on the tunnel itself.
    """

    def __init__(self, port, username, password):
        super().__init__()
        recorder = self

        def read_exact(sock, n):
            data = b""
            while len(data) < n:
                chunk = sock.recv(n - len(data))
                if not chunk:
                    raise ConnectionError("client closed")
                data += chunk
            return data

        class Handler(socketserver.BaseRequestHandler):
            def handle(self):
                sock = self.request
                try:
                    version, count = read_exact(sock, 2)
                    methods = read_exact(sock, count)
                    if version != 5 or 2 not in methods:
                        recorder.record("REJECT no-userpass-method")
                        sock.sendall(b"\x05\xff")
                        return
                    sock.sendall(b"\x05\x02")
                    _, ulen = read_exact(sock, 2)
                    user = read_exact(sock, ulen).decode()
                    (plen,) = read_exact(sock, 1)
                    pwd = read_exact(sock, plen).decode()
                    if (user, pwd) != (username, password):
                        recorder.record(f"AUTH-FAIL {user}")
                        sock.sendall(b"\x01\x01")
                        return
                    sock.sendall(b"\x01\x00")

                    _, cmd, _, atyp = read_exact(sock, 4)
                    if atyp == 3:
                        (length,) = read_exact(sock, 1)
                        host = "domain:" + read_exact(sock, length).decode()
                    elif atyp == 1:
                        host = "ip:" + socket.inet_ntoa(read_exact(sock, 4))
                    else:
                        host = "ip6:" + socket.inet_ntop(socket.AF_INET6, read_exact(sock, 16))
                    (port_,) = struct.unpack("!H", read_exact(sock, 2))
                    recorder.record(f"CONNECT {host}:{port_}")
                    sock.sendall(b"\x05\x00\x00\x01" + socket.inet_aton("127.0.0.1") + struct.pack("!H", port_))

                    request = b""
                    while b"\r\n\r\n" not in request:
                        chunk = sock.recv(4096)
                        if not chunk:
                            return
                        request += chunk
                    line = request.split(b"\r\n", 1)[0].decode(errors="replace")
                    recorder.record(f"HTTP {line}")
                    body = f"VIA SOCKS {host}:{port_} {line}".encode()
                    sock.sendall(
                        b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\n"
                        + f"Content-Length: {len(body)}\r\n\r\n".encode() + body
                    )
                except (ConnectionError, OSError, ValueError):
                    pass

        class Server(socketserver.ThreadingTCPServer):
            allow_reuse_address = True
            daemon_threads = True

        self.server = Server(("127.0.0.1", port), Handler)

    def start(self):
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def stop(self):
        self.server.shutdown()
        self.server.server_close()
