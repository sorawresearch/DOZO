"""Exercise the actual listener and the peer addresses passed to HTTP handlers."""

from http.server import BaseHTTPRequestHandler
from pathlib import Path
import socket
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from workbench_http import WorkbenchHTTPServer


def ipv6_available():
    """socket.has_ipv6 reflects the build. A host can still disable IPv6 in its kernel."""
    if not socket.has_ipv6:
        return False
    try:
        with socket.socket(socket.AF_INET6, socket.SOCK_STREAM) as probe:
            probe.bind(("::1", 0))
    except OSError:
        return False
    return True


class SocketListenerTest(unittest.TestCase):
    def listener(self, host):
        server = WorkbenchHTTPServer((host, 0), BaseHTTPRequestHandler)
        self.addCleanup(server.server_close)
        server.socket.settimeout(2)
        return server

    def assert_peer(self, server, host):
        with socket.create_connection((host, server.server_port), timeout=2) as client:
            connection, peer = server.get_request()
            with connection:
                self.assertEqual(peer, client.getsockname())

    @unittest.skipUnless(socket.has_dualstack_ipv6(), "requires a dual-stack socket")
    def test_wildcard_accepts_both_families_on_one_port(self):
        server = self.listener("*")
        self.assertEqual(server.server_address[0], "::")
        self.assertEqual(server.socket.getsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY), 0)
        self.assert_peer(server, "127.0.0.1")
        self.assert_peer(server, "::1")

    def test_wildcard_without_dual_stack_accepts_ipv4(self):
        with patch.object(socket, "has_dualstack_ipv6", return_value=False):
            server = self.listener("*")
        self.assertEqual(server.server_address[0], "0.0.0.0")
        self.assert_peer(server, "127.0.0.1")

    def test_concrete_ipv4_binds_the_requested_address(self):
        server = self.listener("127.0.0.1")
        self.assertEqual(server.server_address[0], "127.0.0.1")
        self.assert_peer(server, "127.0.0.1")

    @unittest.skipUnless(ipv6_available(), "requires IPv6 on this host")
    def test_explicit_ipv6_listeners_are_ipv6_only(self):
        for host in ("::", "::1"):
            with self.subTest(host=host):
                server = self.listener(host)
                self.assertEqual(server.server_address[0], host)
                self.assertEqual(server.socket.getsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY), 1)
                self.assert_peer(server, "::1")
