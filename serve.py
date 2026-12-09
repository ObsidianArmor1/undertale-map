"""Server for the map.

Compared with `python3 -m http.server` it:
  * keeps connections alive (HTTP/1.1), so the browser doesn't open a new TCP connection per tile;
  * marks tiles as cacheable for a year (their URLs carry ?v=<build time>, so a rebuild busts the cache);
  * makes the browser re-check everything else, so edits to the page show up on reload;
  * only serves the site itself (no folder listings, build tools or this script).

usage: python3 serve.py [port] [--lan]
  port   default 8791
  --lan  listen on every network interface so phones, tablets and other computers on the
         same network can open it (default: this computer only)
"""
import functools
import http.server
import os
import socket
import sys

PUBLIC = ("/index.html", "/app.js", "/style.css", "/data.js", "/vendor/", "/tiles/")


class Handler(http.server.SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                      ".webp": "image/webp", ".js": "text/javascript", ".woff2": "font/woff2"}

    def send_head(self):
        path = self.path.split("?", 1)[0].split("#", 1)[0]
        if path == "/":
            path = "/index.html"
        if not path.startswith(PUBLIC) or path.endswith("/") or ".." in path:
            self.send_error(404)
            return None
        return super().send_head()

    def end_headers(self):
        if self.path.startswith("/tiles/"):
            self.send_header("Cache-Control", "public, max-age=31536000, immutable")
        else:
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, fmt, *args):  # tiles would flood the log
        if not self.path.startswith("/tiles/"):
            super().log_message(fmt, *args)


def lan_address():
    """This computer's address on the local network (no traffic is sent)."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))
        return s.getsockname()[0]
    except OSError:
        return None
    finally:
        s.close()


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    lan = "--lan" in sys.argv[1:]
    port = int(args[0]) if args else 8791
    root = os.path.dirname(os.path.abspath(__file__))
    server = http.server.ThreadingHTTPServer(("0.0.0.0" if lan else "127.0.0.1", port),
                                             functools.partial(Handler, directory=root))
    print(f"Undertale map on this computer: http://localhost:{port}/")
    if lan:
        ip = lan_address()
        print(f"On other devices on your network: http://{ip}:{port}/" if ip else
              "Network address not found; check System Settings > Network for this Mac's IP.")
    print("Press Ctrl+C to stop.", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
