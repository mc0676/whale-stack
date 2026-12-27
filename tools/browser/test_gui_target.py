"""Run with python3 -m unittest discover -s tools/browser."""
import socket
import unittest
from unittest.mock import patch
from gui_target import public_host


class PublicTargetTests(unittest.TestCase):
    @patch('gui_target.socket.getaddrinfo')
    def test_canonical_host(self, dns):
        dns.return_value = [(None, None, None, None, ('93.184.216.34', 443))]
        self.assertEqual(public_host('https://Example.ORG:443/@user?q=x#page'), 'example.org')
        dns.assert_called_once_with('example.org', 443, type=socket.SOCK_STREAM)

    @patch('gui_target.socket.getaddrinfo')
    def test_reject_before_dns(self, dns):
        for url in ['http://example.org', 'file:///tmp', 'https://localhost/', 'https://127.0.0.1',
                    'https://[::1]/', 'https://example.org:80', 'https://a:b@example.org/',
                    'https://example.org/\nnext', 'https://example.org\\@host.com',
                    'https://a.local', 'https://a.internal', 'https://a.home.arpa']:
            with self.subTest(url=url), self.assertRaises(ValueError):
                public_host(url)
        dns.assert_not_called()

    @patch('gui_target.socket.getaddrinfo')
    def test_all_answers_must_be_public(self, dns):
        for addr in ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.168.0.1',
                     '100.64.0.1', '224.0.0.1', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1']:
            dns.return_value = [(None, None, None, None, (ip, 443)) for ip in ['93.184.216.34', addr]]
            with self.subTest(addr=addr), self.assertRaises(ValueError):
                public_host('https://example.org/')
