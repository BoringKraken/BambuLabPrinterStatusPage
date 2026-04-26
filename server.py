#!/usr/bin/env python3
"""
HTTP server with proxy for the Bambu Lab widget
Run this file to start the server, then open http://localhost:8000 in your browser
"""

import http.server
import socketserver
import os
import json
import urllib.request
import urllib.error
import ssl
from pathlib import Path
from urllib.parse import urlparse

PORT = int(os.environ.get('PORT', 8000))
DIRECTORY = Path(__file__).parent
# Read from environment variables; fall back to hardcoded values for local dev
HA_URL = os.environ.get('HA_URL', 'https://homeassistant.emc-local.net')
HA_TOKEN = os.environ.get('HA_TOKEN', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJiZDIwM2YyM2ExMjQ0YWFiOWYxODY4OWQ2ZGFjOGVlZCIsImlhdCI6MTc2NTEwMDMzNiwiZXhwIjoyMDgwNDYwMzM2fQ.mCojZtxqSXsQYtKqZQ_222vx_EBEpxZK37FDcSA62xA')

class ProxyHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(DIRECTORY), **kwargs)

    def do_GET(self):
        # Proxy requests to /api/* to Home Assistant
        if self.path.startswith('/api/'):
            self.proxy_to_ha()
        elif self.path == '/favicon.ico':
            self.send_response(204)
            self.end_headers()
        else:
            # Serve static files
            try:
                super().do_GET()
            except (BrokenPipeError, ConnectionResetError):
                pass  # Client disconnected, ignore

    def proxy_to_ha(self):
        """Proxy API requests to Home Assistant"""
        try:
            url = f"{HA_URL}{self.path}"
            print(f"📡 Proxying: {self.path} -> {url}")
            
            req = urllib.request.Request(
                url,
                headers={
                    'Authorization': f'Bearer {HA_TOKEN}',
                    'Content-Type': 'application/json'
                }
            )
            
            # Create SSL context that doesn't verify certificates (for self-signed certs)
            ssl_context = ssl.create_default_context()
            ssl_context.check_hostname = False
            ssl_context.verify_mode = ssl.CERT_NONE
            
            with urllib.request.urlopen(req, context=ssl_context, timeout=10) as response:
                data = response.read()
                
                self.send_response(response.status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Access-Control-Allow-Origin', '*')
                self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
                self.send_header('Access-Control-Allow-Headers', 'Content-Type, Authorization')
                self.send_header('Content-Length', len(data))
                self.end_headers()
                
                try:
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    pass  # Client disconnected, ignore
                print(f"✓ Response: {response.status}")

        except urllib.error.HTTPError as e:
            print(f"✗ HTTP Error: {e.code}")
            try:
                self.send_response(e.code)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Access-Control-Allow-Origin', '*')
                self.end_headers()
                self.wfile.write(json.dumps({'error': str(e)}).encode())
            except (BrokenPipeError, ConnectionResetError):
                pass

        except Exception as e:
            print(f"✗ Error: {e}")
            try:
                self.send_response(500)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Access-Control-Allow-Origin', '*')
                self.end_headers()
                self.wfile.write(json.dumps({'error': str(e)}).encode())
            except (BrokenPipeError, ConnectionResetError):
                pass

    def do_OPTIONS(self):
        """Handle CORS preflight requests"""
        self.send_response(200)
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type, Authorization')
        self.end_headers()

    def end_headers(self):
        """Add CORS and no-cache headers to all responses"""
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type, Authorization')
        self.send_header('Cache-Control', 'no-cache, no-store, must-revalidate')
        self.send_header('Pragma', 'no-cache')
        self.send_header('Expires', '0')
        super().end_headers()

if __name__ == '__main__':
    os.chdir(DIRECTORY)
    
    with socketserver.TCPServer(("", PORT), ProxyHandler) as httpd:
        print(f"🚀 Bambu Lab Widget Server with Proxy")
        print(f"📍 Serving files from: {DIRECTORY}")
        print(f"🔗 Proxying API calls to: {HA_URL}")
        print(f"🌐 Open in browser: http://localhost:{PORT}")
        print(f"⏹️  Press Ctrl+C to stop\n")
        
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\n✓ Server stopped")
