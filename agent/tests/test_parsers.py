# -*- coding: utf-8 -*-
"""
Unit tests for VMMon Agent pure parsers, fingerprint engine, health classification,
and HTTP API handler. Runnable on Windows & Linux with Python 3.7+.
"""

import contextlib
import io
import json
import os
import struct
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from typing import Optional
from unittest import mock

# Ensure agent directory is on sys.path
AGENT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if AGENT_DIR not in sys.path:
    sys.path.insert(0, AGENT_DIR)

import vmmon_agent  # noqa: E402


class TestProcStatParser(unittest.TestCase):
    def test_cpu_delta_to_percent(self) -> None:
        stat_t1 = """\
cpu  1000 0 500 8000 300 0 0 200 0 0
cpu0 600 0 200 4000 100 0 0 100 0 0
cpu1 400 0 300 4000 200 0 0 100 0 0
intr 12345
btime 1732000000
processes 4321
"""
        # Total delta = 1000 ticks (core0: 500, core1: 500)
        # Total: user +100, sys +50, idle +800, iowait +30, steal +20 -> busy = 170 -> 17.0%
        # Core0: user +50, sys +0, idle +400, iowait +25, steal +25 -> busy = 75/500 = 15.0%
        # Core1: user +50, sys +50, idle +400, iowait +5, steal -5(clamped 0) -> let's use +0:
        stat_t2 = """\
cpu  1100 0 550 8800 330 0 0 220 0 0
cpu0 650 0 200 4400 125 0 0 125 0 0
cpu1 450 0 350 4400 205 0 0 95 0 0
btime 1732000000
"""
        p1 = vmmon_agent.parse_proc_stat(stat_t1)
        p2 = vmmon_agent.parse_proc_stat(stat_t2)

        self.assertEqual(p1["btime"], 1732000000.0)
        self.assertEqual(len(p1["cores"]), 2)

        cpu = vmmon_agent.compute_cpu_percent(p1, p2)
        self.assertAlmostEqual(cpu["percent"], 17.0, places=1)
        self.assertAlmostEqual(cpu["iowait"], 3.0, places=1)
        self.assertAlmostEqual(cpu["steal"], 2.0, places=1)
        self.assertEqual(len(cpu["per_core"]), 2)
        self.assertAlmostEqual(cpu["per_core"][0], 15.0, places=1)
        self.assertAlmostEqual(cpu["per_core"][1], 19.0, places=1)


class TestProcMeminfoParser(unittest.TestCase):
    def test_parse_proc_meminfo(self) -> None:
        fixture = """\
MemTotal:        4000000 kB
MemFree:         1000000 kB
MemAvailable:    2400000 kB
Buffers:          200000 kB
Cached:          1200000 kB
SwapTotal:       1000000 kB
SwapFree:         750000 kB
"""
        mem = vmmon_agent.parse_proc_meminfo(fixture)
        self.assertEqual(mem["total"], 4000000 * 1024)
        self.assertEqual(mem["available"], 2400000 * 1024)
        self.assertEqual(mem["used"], 1600000 * 1024)
        self.assertAlmostEqual(mem["percent"], 40.0, places=1)
        self.assertEqual(mem["buffers"], 200000 * 1024)
        self.assertEqual(mem["cached"], 1200000 * 1024)
        self.assertEqual(mem["swap_total"], 1000000 * 1024)
        self.assertEqual(mem["swap_used"], 250000 * 1024)


class TestProcNetDevParser(unittest.TestCase):
    def test_parse_and_compute_net_dev(self) -> None:
        net_t1 = """\
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 9999999    1000    0    0    0     0          0         0  9999999    1000    0    0    0     0       0          0
docker0: 555555     500    0    0    0     0          0         0   555555     500    0    0    0     0       0          0
veth1a2b: 44444      40    0    0    0     0          0         0    44444      40    0    0    0     0       0          0
br-1234:  33333      30    0    0    0     0          0         0    33333      30    0    0    0     0       0          0
  ens4: 1000000    1000    0    0    0     0          0         0  2000000    2000    0    0    0     0       0          0
"""
        net_t2 = """\
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 9999999    1000    0    0    0     0          0         0  9999999    1000    0    0    0     0       0          0
  ens4: 1050000    1050    0    0    0     0          0         0  2100000    2100    0    0    0     0       0          0
"""
        p1 = vmmon_agent.parse_proc_net_dev(net_t1)
        p2 = vmmon_agent.parse_proc_net_dev(net_t2)

        # Filtered interfaces (lo, docker0, veth*, br-*) must not appear
        self.assertEqual(list(p1.keys()), ["ens4"])

        metrics = vmmon_agent.compute_net_metrics(p1, p2, dt=2.0)
        self.assertEqual(metrics["rx_bps"], 25000)
        self.assertEqual(metrics["tx_bps"], 50000)
        self.assertEqual(metrics["rx_total"], 1050000)
        self.assertEqual(metrics["tx_total"], 2100000)
        self.assertEqual(len(metrics["interfaces"]), 1)
        self.assertEqual(metrics["interfaces"][0]["name"], "ens4")


class TestProcNetTcpParser(unittest.TestCase):
    def test_ipv4_and_ipv6_parsing_and_state_summary(self) -> None:
        tcp4_fixture = """\
  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:2537 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 10001 1 0000000000000000 100 0 0 10 0
   1: 00000000:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000    33        0 10002 1 0000000000000000 100 0 0 10 0
   2: 0A000001:0050 0B000002:C350 01 00000000:00000000 00:00000000 00000000    33        0 10003 1 0000000000000000 100 0 0 10 0
   3: 0A000001:0050 0C000003:C351 06 00000000:00000000 00:00000000 00000000     0        0 0 1 0000000000000000 100 0 0 10 0
"""
        tcp6_fixture = """\
  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000001000000:2328 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 20001 1 0000000000000000 100 0 0 10 0
   1: 00000000000000000000000000000000:01BB 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 20002 1 0000000000000000 100 0 0 10 0
"""
        entries4 = vmmon_agent.parse_proc_net_tcp(tcp4_fixture)
        entries6 = vmmon_agent.parse_proc_net_tcp(tcp6_fixture)

        self.assertEqual(len(entries4), 4)
        self.assertEqual(entries4[0]["local_ip"], "127.0.0.1")
        self.assertEqual(entries4[0]["local_port"], 9527)
        self.assertEqual(entries4[0]["state"], "0A")
        self.assertEqual(entries4[0]["state_name"], "LISTEN")
        self.assertEqual(entries4[0]["inode"], 10001)

        self.assertEqual(entries4[1]["local_ip"], "0.0.0.0")
        self.assertEqual(entries4[1]["local_port"], 80)

        self.assertEqual(entries4[2]["local_ip"], "1.0.0.10")
        self.assertEqual(entries4[2]["rem_ip"], "2.0.0.11")
        self.assertEqual(entries4[2]["rem_port"], 50000)
        self.assertEqual(entries4[2]["state_name"], "ESTABLISHED")

        self.assertEqual(len(entries6), 2)
        self.assertEqual(entries6[0]["local_ip"], "::1")
        self.assertEqual(entries6[0]["local_port"], 9000)
        self.assertEqual(entries6[1]["local_ip"], "::")
        self.assertEqual(entries6[1]["local_port"], 443)

        summary = vmmon_agent.summarize_tcp_states(entries4 + entries6)
        self.assertEqual(summary["listen"], 4)
        self.assertEqual(summary["established"], 1)
        self.assertEqual(summary["time_wait"], 1)


class TestProcDiskstatsAndMounts(unittest.TestCase):
    def test_diskstats_whole_disks_only(self) -> None:
        d1 = """\
   7       0 loop0 100 0 800 10 0 0 0 0 0 10 10
   8       0 sda 1000 0 20000 100 500 0 10000 50 0 100 150
   8       1 sda1 900 0 18000 90 450 0 9000 45 0 90 135
 259       0 nvme0n1 200 0 4000 20 100 0 2000 10 0 20 30
 259       1 nvme0n1p1 200 0 4000 20 100 0 2000 10 0 20 30
 253       0 dm-0 50 0 500 5 50 0 500 5 0 5 10
"""
        d2 = """\
   8       0 sda 1020 0 20200 110 510 0 10400 60 0 105 160
   8       1 sda1 920 0 18200 95 460 0 9400 50 0 95 145
 259       0 nvme0n1 210 0 4100 25 105 0 2100 15 0 22 35
"""
        p1 = vmmon_agent.parse_proc_diskstats(d1)
        p2 = vmmon_agent.parse_proc_diskstats(d2)

        # Must only contain whole disks sda and nvme0n1, not loop0, sda1, nvme0n1p1, dm-0
        self.assertEqual(sorted(p1.keys()), ["nvme0n1", "sda"])

        # sda delta: read +20 ios, +200 sectors (102400 B); write +10 ios, +400 sectors (204800 B)
        # nvme0n1 delta: read +10 ios, +100 sectors (51200 B); write +5 ios, +100 sectors (51200 B)
        # Total over dt=1.0s: read_bps = 153600, write_bps = 256000, read_iops = 30, write_iops = 15
        io = vmmon_agent.compute_disk_io_metrics(p1, p2, dt=1.0)
        self.assertEqual(io["read_bps"], 153600)
        self.assertEqual(io["write_bps"], 256000)
        self.assertEqual(io["read_iops"], 30)
        self.assertEqual(io["write_iops"], 15)

    def test_parse_proc_mounts_filters_pseudo_fs(self) -> None:
        mounts_text = """\
sysfs /sys sysfs rw,nosuid,nodev,noexec,relatime 0 0
proc /proc proc rw,nosuid,nodev,noexec,relatime 0 0
udev /dev devtmpfs rw,nosuid,relatime,size=1980000k 0 0
tmpfs /run tmpfs rw,nosuid,nodev 0 0
/dev/sda1 / ext4 rw,relatime,discard 0 0
/dev/sda15 /boot/efi vfat rw,relatime 0 0
/dev/loop0 /snap/core20/1974 squashfs ro,nodev,relatime 0 0
overlay /var/lib/docker/overlay2/abc/merged overlay rw,relatime 0 0
/dev/sdb1 /mnt/data\\040disk xfs rw,relatime 0 0
"""
        mounts = vmmon_agent.parse_proc_mounts(mounts_text)
        self.assertEqual(len(mounts), 3)
        self.assertEqual(mounts[0]["mount"], "/")
        self.assertEqual(mounts[1]["mount"], "/boot/efi")
        self.assertEqual(mounts[2]["mount"], "/mnt/data disk")


class TestDockerLogDemux(unittest.TestCase):
    @staticmethod
    def _make_frame(stream_type: int, text: str) -> bytes:
        payload = text.encode("utf-8")
        header = struct.pack(">BxxxI", stream_type, len(payload))
        return header + payload

    def test_demux_multiplexed_stream(self) -> None:
        raw = (
            self._make_frame(1, "2026-11-22T10:00:00Z stdout line 1\n")
            + self._make_frame(2, "2026-11-22T10:00:01Z stderr line 2\r\n")
            + self._make_frame(1, "2026-11-22T10:00:02Z line 3a\n2026-11-22T10:00:03Z line 3b\n")
        )
        lines = vmmon_agent.demux_docker_logs(raw)
        self.assertEqual(
            lines,
            [
                "2026-11-22T10:00:00Z stdout line 1",
                "2026-11-22T10:00:01Z stderr line 2",
                "2026-11-22T10:00:02Z line 3a",
                "2026-11-22T10:00:03Z line 3b",
            ],
        )

    def test_demux_plain_tty_stream(self) -> None:
        raw = b"2026-11-22T10:00:00Z plain tty line 1\n2026-11-22T10:00:01Z plain tty line 2\n"
        lines = vmmon_agent.demux_docker_logs(raw)
        self.assertEqual(
            lines,
            [
                "2026-11-22T10:00:00Z plain tty line 1",
                "2026-11-22T10:00:01Z plain tty line 2",
            ],
        )


class TestFingerprintMatching(unittest.TestCase):
    def test_image_fingerprint_and_port_mapping(self) -> None:
        fp = vmmon_agent.match_fingerprint(
            image="portainer/portainer-ce:latest",
            ports=[{"port": 9443, "host_port": 19443, "proto": "tcp", "bind": "0.0.0.0"}],
        )
        self.assertTrue(fp["matched"])
        self.assertEqual(fp["kind"], "portainer")
        self.assertEqual(fp["display_name"], "Portainer")
        self.assertEqual(fp["category"], "panel")
        self.assertEqual(fp["web"], {"port": 19443, "scheme": "https", "path": "/"})

    def test_specific_app_beats_generic_runtime(self) -> None:
        # Uptime Kuma runs on node; must match uptime-kuma, not generic nodejs
        fp = vmmon_agent.match_fingerprint(
            image="louislam/uptime-kuma:1",
            process="node",
            cmdline="node server/server.js",
            ports=[{"port": 3001, "host_port": 3001}],
        )
        self.assertEqual(fp["kind"], "uptime-kuma")
        self.assertEqual(fp["category"], "monitoring")

    def test_bt_panel_admin_path(self) -> None:
        fp = vmmon_agent.match_fingerprint(
            process="BT-Panel",
            ports=[{"port": 8888, "host_port": 8888}],
            bt_admin_path="my_secret_entry\n",
        )
        self.assertTrue(fp["matched"])
        self.assertEqual(fp["kind"], "bt")
        self.assertEqual(fp["category"], "panel")
        self.assertEqual(
            fp["web"],
            {"port": 8888, "scheme": "http", "path": "/my_secret_entry"},
        )

    def test_port_fallback_matching(self) -> None:
        fp = vmmon_agent.match_fingerprint(
            process="custom-db-wrapper",
            ports=[{"port": 6379, "host_port": 6379}],
        )
        self.assertTrue(fp["matched"])
        self.assertEqual(fp["kind"], "redis")
        self.assertEqual(fp["category"], "cache")
        self.assertIsNone(fp["web"])

    def test_unknown_service_fallback(self) -> None:
        fp = vmmon_agent.match_fingerprint(
            process="my_custom_binary",
            ports=[{"port": 4567, "host_port": 4567}],
        )
        self.assertFalse(fp["matched"])
        self.assertEqual(fp["kind"], "unknown")
        self.assertEqual(fp["category"], "app")
        self.assertEqual(fp["display_name"], "My Custom Binary")


class TestHealthClassification(unittest.TestCase):
    def test_health_classification_rules(self) -> None:
        # stopped -> stopped
        self.assertEqual(vmmon_agent.classify_health("stopped"), "stopped")
        # stopped intentionally via SIGINT (130), SIGKILL (137), SIGTERM (143) without OOM -> stopped
        self.assertEqual(vmmon_agent.classify_health("stopped", exit_code=130), "stopped")
        self.assertEqual(vmmon_agent.classify_health("stopped", exit_code=137), "stopped")
        self.assertEqual(vmmon_agent.classify_health("stopped", exit_code=143), "stopped")
        # stopped with exit 137 + OOMKilled -> down
        self.assertEqual(vmmon_agent.classify_health("stopped", exit_code=137, oom_killed=True), "down")
        # stopped with crash exit code 1 -> down
        self.assertEqual(vmmon_agent.classify_health("stopped", exit_code=1), "down")
        # failed -> down
        self.assertEqual(vmmon_agent.classify_health("failed"), "down")
        # restarting -> degraded
        self.assertEqual(vmmon_agent.classify_health("restarting"), "degraded")
        # running + check failing -> down
        self.assertEqual(
            vmmon_agent.classify_health(
                "running", check={"ok": False, "latency_ms": 10.0}
            ),
            "down",
        )
        # running + latency > 1500ms -> degraded
        self.assertEqual(
            vmmon_agent.classify_health(
                "running", check={"ok": True, "latency_ms": 1850.5}
            ),
            "degraded",
        )
        # running + container unhealthy -> degraded
        self.assertEqual(
            vmmon_agent.classify_health(
                "running",
                check={"ok": True, "latency_ms": 20.0},
                container_health="unhealthy",
            ),
            "degraded",
        )
        # running + check ok -> healthy
        self.assertEqual(
            vmmon_agent.classify_health(
                "running", check={"ok": True, "latency_ms": 15.2}
            ),
            "healthy",
        )
        # running + no check yet -> unknown
        self.assertEqual(vmmon_agent.classify_health("running"), "unknown")


class TestProcessAndCgroupParsers(unittest.TestCase):
    def test_parse_proc_pid_stat_with_parens_and_spaces(self) -> None:
        stat_line = (
            "1234 (nginx: worker (1)) S 1 1234 1234 0 -1 4194304 "
            "100 0 0 0 150 50 0 0 20 0 1 0 98765 12345678 2048 18446744073709551615"
        )
        parsed = vmmon_agent.parse_proc_pid_stat(stat_line)
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertEqual(parsed["pid"], 1234)
        self.assertEqual(parsed["name"], "nginx: worker (1)")
        self.assertEqual(parsed["ticks"], 200)
        self.assertEqual(parsed["starttime"], 98765)
        self.assertEqual(parsed["rss_pages"], 2048)

    def test_extract_cgroup_owner(self) -> None:
        cg_docker = "0::/system.slice/docker-a1b2c3d4e5f60123456789abcdef.scope\n"
        docker_id, unit = vmmon_agent.extract_cgroup_owner(cg_docker)
        self.assertEqual(docker_id, "a1b2c3d4e5f60123456789abcdef")

        cg_systemd = "0::/system.slice/nginx.service\n"
        docker_id2, unit2 = vmmon_agent.extract_cgroup_owner(cg_systemd)
        self.assertIsNone(docker_id2)
        self.assertEqual(unit2, "nginx.service")

    def test_registry_port_image_matching_and_cache_pruning(self) -> None:
        self.assertEqual(
            vmmon_agent.strip_image_tag("localhost:5000/nginx:latest"),
            "localhost:5000/nginx",
        )
        self.assertEqual(
            vmmon_agent.strip_image_tag("harbor.local:8443/team/redis:7-alpine@sha256:deadbeef"),
            "harbor.local:8443/team/redis",
        )
        self.assertEqual(
            vmmon_agent.strip_image_tag("localhost:5000/grafana"),
            "localhost:5000/grafana",
        )
        fp = vmmon_agent.match_fingerprint(image="localhost:5000/nginx:latest", ports=[8080])
        self.assertTrue(fp["matched"])
        self.assertEqual(fp["kind"], "nginx")

        fp2 = vmmon_agent.match_fingerprint(image="registry.internal:5443/ops/portainer-ce:2.20", ports=[9443])
        self.assertTrue(fp2["matched"])
        self.assertEqual(fp2["kind"], "portainer")


class TestConfigAndHTTPServer(unittest.TestCase):
    def test_config_creation_and_http_endpoints(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg_path = os.path.join(tmpdir, "config.json")
            cfg = vmmon_agent.load_or_create_config(cfg_path)
            self.assertEqual(len(cfg["token"]), 64)

            state = vmmon_agent.AgentState(cfg)
            state._info_cache = {
                "agent_version": vmmon_agent.AGENT_VERSION,
                "hostname": "test-vm",
                "os": "Debian GNU/Linux 12",
                "kernel": "6.1.0",
                "arch": "x86_64",
                "cpu_model": "AMD EPYC",
                "cpu_count": 2,
                "mem_total": 4096,
                "boot_time": 1732000000.0,
                "docker": False,
                "systemd": True,
            }

            server = vmmon_agent.AgentHTTPServer(
                ("127.0.0.1", 0), vmmon_agent.AgentRequestHandler, state
            )
            port = server.server_address[1]
            t = threading.Thread(target=server.serve_forever, daemon=True)
            t.start()

            try:
                base_url = "http://127.0.0.1:{}".format(port)

                # 1. /api/v1/health requires no auth
                with urllib.request.urlopen(base_url + "/api/v1/health", timeout=2) as resp:
                    self.assertEqual(resp.status, 200)
                    data = json.loads(resp.read().decode("utf-8"))
                    self.assertEqual(data, {"ok": True, "version": vmmon_agent.AGENT_VERSION})

                # 2. /api/v1/info without token -> 401
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(base_url + "/api/v1/info", timeout=2)
                self.assertEqual(ctx.exception.code, 401)
                ctx.exception.close()

                # 3. /api/v1/info with valid Bearer token -> 200
                req = urllib.request.Request(
                    base_url + "/api/v1/info",
                    headers={"Authorization": "Bearer " + cfg["token"]},
                )
                with urllib.request.urlopen(req, timeout=2) as resp:
                    self.assertEqual(resp.status, 200)
                    info = json.loads(resp.read().decode("utf-8"))
                    self.assertEqual(info["hostname"], "test-vm")

                # 4. Non-ASCII Bearer header must return 401 cleanly (not crash with TypeError)
                import http.client
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
                try:
                    conn.putrequest("GET", "/api/v1/info")
                    conn.putheader("Authorization", "Bearer \xff\xfe\u4e2d".encode("utf-8"))
                    conn.endheaders()
                    resp_bad = conn.getresponse()
                    self.assertEqual(resp_bad.status, 401)
                    resp_bad.read()
                finally:
                    conn.close()

                # 4b. H-01: Persistent HTTP/1.1 Keep-Alive reuses the same TCP socket across requests
                ka = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
                try:
                    auth_hdr = {"Authorization": "Bearer " + cfg["token"]}
                    ka.request("GET", "/api/v1/health")
                    r1 = ka.getresponse()
                    r1.read()
                    self.assertEqual(r1.status, 200)
                    self.assertEqual((r1.getheader("Connection") or "").lower(), "keep-alive")
                    fd1 = ka.sock.fileno() if ka.sock else -1

                    ka.request("GET", "/api/v1/info", headers=auth_hdr)
                    r2 = ka.getresponse()
                    r2.read()
                    self.assertEqual(r2.status, 200)
                    self.assertEqual((r2.getheader("Connection") or "").lower(), "keep-alive")
                    fd2 = ka.sock.fileno() if ka.sock else -2
                    self.assertEqual(fd1, fd2)
                    self.assertGreaterEqual(fd1, 0)

                    # Unauthenticated POST must force Connection: close so unread body cannot desync
                    ka.request("POST", "/api/v1/services/systemd:nginx/action", body=b'{"action":"restart"}')
                    r3 = ka.getresponse()
                    r3.read()
                    self.assertEqual(r3.status, 401)
                    self.assertEqual((r3.getheader("Connection") or "").lower(), "close")
                finally:
                    ka.close()

                # 4c. M-05: Non-dict JSON POST payloads return 400 cleanly; short body returns 400 + Connection: close
                for bad_body in (b"[]", b"null", b"123", b'"restart"'):
                    conn_post = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
                    try:
                        conn_post.request(
                            "POST",
                            "/api/v1/services/systemd:nginx/action",
                            body=bad_body,
                            headers={"Authorization": "Bearer " + cfg["token"], "Content-Type": "application/json"},
                        )
                        r_bad = conn_post.getresponse()
                        r_bad.read()
                        self.assertEqual(r_bad.status, 400)
                    finally:
                        conn_post.close()

                import socket as _sock
                raw_sock = _sock.create_connection(("127.0.0.1", port), timeout=2)
                try:
                    req_bytes = (
                        "POST /api/v1/services/systemd:nginx/action HTTP/1.1\r\n"
                        "Host: 127.0.0.1\r\n"
                        f"Authorization: Bearer {cfg['token']}\r\n"
                        "Content-Length: 40\r\n"
                        "\r\n"
                        "{\"a\":"
                    ).encode("ascii")
                    raw_sock.sendall(req_bytes)
                    raw_sock.shutdown(_sock.SHUT_WR)
                    raw_resp = b""
                    while True:
                        chunk = raw_sock.recv(4096)
                        if not chunk:
                            break
                        raw_resp += chunk
                    resp_text = raw_resp.decode("utf-8", errors="replace")
                    self.assertIn("400", resp_text.splitlines()[0])
                    self.assertIn("connection: close", resp_text.lower())
                finally:
                    raw_sock.close()

                # 5. Crashed container (non-zero _exit_code) stays 'down' across health checks and strips '_' keys
                state._services_cache = {
                    "ts": 1732000000.0,
                    "services": [
                        {
                            "id": "docker:crashed-app",
                            "name": "crashed-app",
                            "display_name": "Crashed App",
                            "kind": "unknown",
                            "category": "app",
                            "source": "docker",
                            "status": "stopped",
                            "health": "down",
                            "_exit_code": 1,
                            "_oom_killed": False,
                            "ports": [],
                            "web": None,
                            "check": None,
                            "uptime": None,
                            "container": {"id": "deadbeef1234", "health": None},
                        }
                    ],
                }
                state.run_health_checks_once()
                req_svc = urllib.request.Request(
                    base_url + "/api/v1/services",
                    headers={"Authorization": "Bearer " + cfg["token"]},
                )
                with urllib.request.urlopen(req_svc, timeout=2) as resp_svc:
                    self.assertEqual(resp_svc.status, 200)
                    svcs = json.loads(resp_svc.read().decode("utf-8"))["services"]
                    self.assertEqual(len(svcs), 1)
                    self.assertEqual(svcs[0]["health"], "down")
                    self.assertNotIn("_exit_code", svcs[0])
                    self.assertNotIn("_oom_killed", svcs[0])
            finally:
                server.shutdown()
                server.server_close()


class TestSockstatAndUdpAndParallelWorkers(unittest.TestCase):
    def test_parse_proc_net_sockstat_ipv4_and_ipv6(self) -> None:
        s4 = (
            "sockets: used 312\n"
            "TCP: inuse 28 orphan 0 tw 14 alloc 35 mem 6\n"
            "UDP: inuse 5 mem 2\n"
        )
        s6 = (
            "TCP6: inuse 12\n"
            "UDP6: inuse 3\n"
        )
        res = vmmon_agent.parse_proc_net_sockstat(s4, s6, listen_count=9)
        self.assertEqual(res, {"established": 31, "listen": 9, "time_wait": 14})
        self.assertIsNone(vmmon_agent.parse_proc_net_sockstat("", ""))
        self.assertIsNone(vmmon_agent.parse_proc_net_sockstat("UDP: inuse 5\n", ""))

    def test_parse_proc_net_udp_and_fingerprints(self) -> None:
        # 51820 = 0xCA6C on 0.0.0.0:CA6C -> 0.0.0.0:0000 (server listener)
        # second line has remote port 0035 (53) -> connected client socket, must be ignored
        udp_text = (
            "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops\n"
            "   1: 00000000:CA6C 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 45678 2 00000000 0\n"
            "   2: 0100007F:D123 08080808:0035 01 00000000:00000000 00:00000000 00000000  1000        0 45679 2 00000000 0\n"
        )
        entries = vmmon_agent.parse_proc_net_udp(udp_text)
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]["local_port"], 51820)
        self.assertEqual(entries[0]["proto"], "udp")

        # Port fallback 51820 -> wireguard
        fp_wg = vmmon_agent.match_fingerprint(
            process="wireguard",
            ports=[{"port": 51820, "host_port": 51820, "proto": "udp"}],
        )
        self.assertTrue(fp_wg["matched"])
        self.assertEqual(fp_wg["kind"], "wireguard")

        # SnowLuma with port 3001 must match snowluma (WebUI 5099), NOT uptime-kuma
        fp_sl = vmmon_agent.match_fingerprint(
            image="motricseven7/snowluma:latest",
            process="snowluma",
            ports=[
                {"port": 3000, "host_port": 3000},
                {"port": 3001, "host_port": 3001},
                {"port": 5099, "host_port": 5099},
            ],
        )
        self.assertTrue(fp_sl["matched"])
        self.assertEqual(fp_sl["kind"], "snowluma")
        self.assertEqual(fp_sl["web"], {"port": 5099, "scheme": "http", "path": "/"})

    def test_parallel_docker_stats_and_stopped_inspect_cache(self) -> None:
        state = vmmon_agent.AgentState({"token": "test"})
        inspect_calls = []

        class FakeDocker:
            def is_available(self) -> bool:
                return True

            def list_containers(self, all_containers: bool = True):
                if not all_containers:
                    return [
                        {"Id": "111111111111aaaa"},
                        {"Id": "222222222222bbbb"},
                        {"Id": "333333333333cccc"},
                        {"Id": "444444444444dddd"},
                    ]
                return self.current_all

            def get_stats(self, cid: str):
                import time as _t
                _t.sleep(0.12)
                return {
                    "cpu_stats": {"cpu_usage": {"total_usage": 200}, "system_cpu_usage": 2000, "online_cpus": 2},
                    "precpu_stats": {"cpu_usage": {"total_usage": 100}, "system_cpu_usage": 1000},
                    "memory_stats": {"usage": 50_000_000, "limit": 1_000_000_000},
                }

            def inspect_container(self, cid: str):
                inspect_calls.append(cid)
                return {
                    "State": {"Status": "exited", "ExitCode": 0, "Pid": 0},
                    "RestartCount": 0,
                    "Config": {"Labels": {}},
                }

        fake = FakeDocker()
        fake.current_all = [
            {
                "Id": "deadbeef1111222233334444",
                "Names": ["/stopped-box"],
                "Image": "nginx:alpine",
                "State": "exited",
                "Status": "Exited (0) 2 hours ago",
                "Ports": [],
            }
        ]
        state.docker = fake  # type: ignore

        import time as _t
        t0 = _t.monotonic()
        state._refresh_docker_stats()
        elapsed = _t.monotonic() - t0
        # 4 containers * 0.12s = 0.48s sequential; parallel pool finishes well under 0.36s
        self.assertEqual(len(state._docker_stats_cache), 4)
        self.assertLess(elapsed, 0.36)

        # First discovery inspects the exited container; second discovery reuses cached inspect
        state._discover_docker_services({}, None, 1732000000.0)
        state._discover_docker_services({}, None, 1732000005.0)
        self.assertEqual(len(inspect_calls), 1)

        # Once container disappears, cache entry is pruned
        fake.current_all = []
        state._discover_docker_services({}, None, 1732000010.0)
        self.assertEqual(len(state._container_inspect_cache), 0)

    def test_pure_udp_service_marked_healthy(self) -> None:
        state = vmmon_agent.AgentState({"token": "test"})
        state._services_cache = {
            "ts": 1732000000.0,
            "services": [
                {
                    "id": "process:wireguard",
                    "name": "wireguard",
                    "display_name": "WireGuard",
                    "kind": "wireguard",
                    "category": "proxy-tool",
                    "source": "process",
                    "status": "running",
                    "health": "unknown",
                    "ports": [{"port": 51820, "proto": "udp", "bind": "0.0.0.0", "host_port": 51820}],
                    "web": None,
                    "check": None,
                    "uptime": 120.0,
                    "container": None,
                    "systemd": None,
                    "process": None,
                }
            ],
        }
        state.run_health_checks_once()
        svcs = state.get_services()["services"]
        self.assertEqual(svcs[0]["health"], "healthy")

    def test_cgroup_v2_memory_and_cpu_limits(self) -> None:
        self.assertIsNone(vmmon_agent.parse_cgroup_v2_cpu_max("max 100000\n"))
        self.assertAlmostEqual(vmmon_agent.parse_cgroup_v2_cpu_max("150000 100000\n") or 0.0, 1.5)
        self.assertIsNone(vmmon_agent.parse_cgroup_v2_memory_limit("max\n"))
        self.assertEqual(vmmon_agent.parse_cgroup_v2_memory_limit("1073741824\n"), 1073741824)

        host_mem = {
            "total": 16 * 1024 ** 3,
            "used": 8 * 1024 ** 3,
            "available": 8 * 1024 ** 3,
            "percent": 50.0,
            "buffers": 0,
            "cached": 0,
            "swap_total": 0,
            "swap_used": 0,
        }
        # Unlimited cgroup leaves host_mem untouched
        self.assertEqual(
            vmmon_agent.apply_cgroup_v2_memory(host_mem, "max\n", "536870912\n"),
            host_mem,
        )
        # 1 GiB container limit with 600 MiB current and 100 MiB inactive_file -> 500 MiB working set
        gib = 1024 ** 3
        mib = 1024 ** 2
        cg_mem = vmmon_agent.apply_cgroup_v2_memory(
            host_mem,
            str(gib),
            str(600 * mib),
            f"anon {400 * mib}\nfile {200 * mib}\ninactive_file {100 * mib}\n",
        )
        self.assertEqual(cg_mem["total"], gib)
        self.assertEqual(cg_mem["used"], 500 * mib)
        self.assertEqual(cg_mem["available"], gib - 500 * mib)
        self.assertEqual(cg_mem["cached"], 200 * mib)
        self.assertAlmostEqual(cg_mem["percent"], round((500 / 1024) * 100.0, 1))

        # H-09: memory.current == 0 is valid (0% used), whereas missing/unparseable falls back to host_mem untouched
        self.assertEqual(vmmon_agent.parse_cgroup_v2_memory_current("0\n"), 0)
        cg_zero = vmmon_agent.apply_cgroup_v2_memory(host_mem, str(gib), "0\n", "file 0\n")
        self.assertEqual(cg_zero["total"], gib)
        self.assertEqual(cg_zero["used"], 0)
        self.assertEqual(cg_zero["cached"], 0)
        self.assertEqual(cg_zero["percent"], 0.0)
        self.assertEqual(vmmon_agent.apply_cgroup_v2_memory(host_mem, str(gib), None), host_mem)
        self.assertEqual(vmmon_agent.apply_cgroup_v2_memory(host_mem, str(gib), "bad\n"), host_mem)

        # H-08: cgroup v2 cpu.stat usage_usec delta relative to container quota cores
        cpu_stat = "usage_usec 4500000\nuser_usec 3000000\nsystem_usec 1500000\n"
        self.assertEqual(vmmon_agent.parse_cgroup_v2_cpu_usage_usec(cpu_stat), 4500000)
        # 2 cores saturated for 1.0s = 2,000,000 usec -> 100.0%
        self.assertAlmostEqual(vmmon_agent.compute_cgroup_cpu_percent(2500000, 4500000, 1.0, 2.0), 100.0)
        # 0.5 core quota using 250,000 usec in 1.0s -> 50.0%
        self.assertAlmostEqual(vmmon_agent.compute_cgroup_cpu_percent(0, 250000, 1.0, 0.5), 50.0)

        # M-13: container buffers/swap never leak host /proc/meminfo values; memory.swap.* is applied when set
        host_with_swap = dict(host_mem, buffers=2 * gib, cached=4 * gib, swap_total=8 * gib, swap_used=3 * gib)
        cg_swap = vmmon_agent.apply_cgroup_v2_memory(
            host_with_swap,
            str(gib),
            str(256 * mib),
            "file 0\n",
            str(512 * mib),
            str(64 * mib),
        )
        self.assertEqual(cg_swap["buffers"], 0)
        self.assertEqual(cg_swap["cached"], 0)
        self.assertEqual(cg_swap["swap_total"], 512 * mib)
        self.assertEqual(cg_swap["swap_used"], 64 * mib)

        # M-14: resolve_cgroup_v2_container_dir strips vmmon-agent.service leaf while keeping container subtree
        with tempfile.TemporaryDirectory() as cg_root:
            lxc_dir = os.path.join(cg_root, "lxc.payload.ct100")
            os.makedirs(lxc_dir, exist_ok=True)
            self.assertEqual(
                vmmon_agent.resolve_cgroup_v2_container_dir("0::/system.slice/vmmon-agent.service\n", cg_root),
                cg_root,
            )
            self.assertEqual(
                vmmon_agent.resolve_cgroup_v2_container_dir(
                    "0::/lxc.payload.ct100/system.slice/vmmon-agent.service\n", cg_root
                ),
                lxc_dir,
            )

        # M-06: cpuset-only and cpu.max == sched_cpus must still use cgroup v2 cpu.stat
        self.assertEqual(vmmon_agent.resolve_effective_cpu_limit(8, 8, None), (8.0, False))
        self.assertEqual(vmmon_agent.resolve_effective_cpu_limit(8, 2, None), (2.0, True))
        self.assertEqual(vmmon_agent.resolve_effective_cpu_limit(8, 2, 2.0), (2.0, True))
        self.assertEqual(vmmon_agent.resolve_effective_cpu_limit(8, 4, 1.5), (1.5, True))
        self.assertEqual(vmmon_agent.resolve_effective_cpu_limit(8, 2, 4.0), (2.0, True))

        # M-07: Ancestor cgroup v2 hierarchy walks up for stricter memory.max / cpu.max / memory.swap.max
        with tempfile.TemporaryDirectory() as cg_root:
            parent_dir = os.path.join(cg_root, "lxc.payload.ct100")
            child_dir = os.path.join(parent_dir, "user.slice")
            os.makedirs(child_dir, exist_ok=True)
            with open(os.path.join(parent_dir, "memory.max"), "w", encoding="utf-8") as f:
                f.write(f"{2 * gib}\n")
            with open(os.path.join(child_dir, "memory.max"), "w", encoding="utf-8") as f:
                f.write("max\n")
            with open(os.path.join(parent_dir, "cpu.max"), "w", encoding="utf-8") as f:
                f.write("150000 100000\n")
            with open(os.path.join(child_dir, "cpu.max"), "w", encoding="utf-8") as f:
                f.write("300000 100000\n")
            with open(os.path.join(parent_dir, "memory.swap.max"), "w", encoding="utf-8") as f:
                f.write(f"{256 * mib}\n")
            with open(os.path.join(child_dir, "memory.swap.max"), "w", encoding="utf-8") as f:
                f.write("max\n")
            self.assertEqual(vmmon_agent.read_effective_cgroup_v2_memory_limit(child_dir, cg_root), 2 * gib)
            self.assertAlmostEqual(vmmon_agent.read_effective_cgroup_v2_cpu_max(child_dir, cg_root) or 0.0, 1.5)
            self.assertEqual(
                vmmon_agent.read_effective_cgroup_v2_swap_limit_text(child_dir, cg_root),
                str(256 * mib),
            )

        # M-07: Independent swap limit applies even when memory.max is unlimited
        cg_swap_only = vmmon_agent.apply_cgroup_v2_memory(
            host_with_swap,
            "max\n",
            str(512 * mib),
            None,
            str(512 * mib),
            str(128 * mib),
        )
        self.assertEqual(cg_swap_only["total"], host_with_swap["total"])
        self.assertEqual(cg_swap_only["swap_total"], 512 * mib)
        self.assertEqual(cg_swap_only["swap_used"], 128 * mib)

        # M-07: memory.swap.max=max preserves non-zero memory.swap.current while avoiding host swap_used leak on 0
        cg_swap_max_used = vmmon_agent.apply_cgroup_v2_memory(
            host_with_swap,
            str(gib),
            str(256 * mib),
            "file 0\n",
            "max\n",
            str(64 * mib),
        )
        self.assertEqual(cg_swap_max_used["swap_total"], 8 * gib)
        self.assertEqual(cg_swap_max_used["swap_used"], 64 * mib)

        cg_swap_max_zero = vmmon_agent.apply_cgroup_v2_memory(
            host_with_swap,
            str(gib),
            str(256 * mib),
            "file 0\n",
            "max\n",
            "0\n",
        )
        self.assertEqual(cg_swap_max_zero["swap_total"], 0)
        self.assertEqual(cg_swap_max_zero["swap_used"], 0)

        # B8: Container with unlimited RAM + swap.max=max + swap.current=0 must not leak host swap_used,
        # whereas a host root cgroup (in_container_cgroup=False) retains /proc/meminfo swap_used.
        cg_container_unlimited_ram = vmmon_agent.apply_cgroup_v2_memory(
            host_with_swap,
            "max\n",
            str(256 * mib),
            None,
            "max\n",
            "0\n",
            in_container_cgroup=True,
        )
        self.assertEqual(cg_container_unlimited_ram["swap_used"], 0)
        self.assertEqual(cg_container_unlimited_ram["total"], host_with_swap["total"])

        host_root_unlimited = vmmon_agent.apply_cgroup_v2_memory(
            host_with_swap,
            None,
            None,
            None,
            "max\n",
            "0\n",
            in_container_cgroup=False,
        )
        self.assertEqual(host_root_unlimited["swap_used"], 3 * gib)

    def test_v038_systemd_hardening_and_snapshot_isolation(self) -> None:
        state = vmmon_agent.AgentState({"token": "test"})

        # #3: Leading '-' unit names are rejected for both actions and logs; stopping vmmon-agent itself is forbidden
        code_flag, _ = state.perform_service_action("systemd:--root", "restart")
        self.assertEqual(code_flag, 400)
        code_log_flag, _ = state.get_service_logs("systemd:--help", lines=10)
        self.assertEqual(code_log_flag, 400)
        code_self_stop, _ = state.perform_service_action("systemd:vmmon-agent", "stop")
        self.assertEqual(code_self_stop, 403)
        code_self_stop2, _ = state.perform_service_action("systemd:vmmon-agent.service", "stop")
        self.assertEqual(code_self_stop2, 403)

        # #4: get_services() returns independent clean copies without '_' internal keys
        state._services_cache = {
            "ts": 1732000000.0,
            "services": [
                {
                    "id": "docker:web",
                    "name": "web",
                    "status": "running",
                    "health": "healthy",
                    "_exit_code": 0,
                    "ports": [{"port": 8080, "host_port": 8080, "proto": "tcp"}],
                    "container": {"id": "aaaa11112222", "health": None},
                }
            ],
        }
        snap = state.get_services()
        self.assertNotIn("_exit_code", snap["services"][0])
        snap["services"][0]["health"] = "mutated"
        self.assertEqual(state._services_cache["services"][0]["health"], "healthy")

        # B7: Health check results for a changed instance fingerprint (container ID changed) are dropped
        fp1 = state._service_instance_key(state._services_cache["services"][0])
        other = dict(state._services_cache["services"][0], container={"id": "bbbb33334444", "health": None})
        fp2 = state._service_instance_key(other)
        self.assertNotEqual(fp1, fp2)


class TestServiceVisibilityAndProbeHost(unittest.TestCase):
    """Regression tests for false 'down' states and services that were never reported."""

    @staticmethod
    def _state() -> "vmmon_agent.AgentState":
        return vmmon_agent.AgentState({"port": 9527, "check_interval": 10})

    @staticmethod
    def _listener(port: int, comm: str, unit: Optional[str]) -> dict:
        return {
            "port": port, "proto": "tcp", "bind": "0.0.0.0", "host_port": port, "inode": port, "pid": port,
            "comm": comm, "cmdline": comm, "docker_id": None, "systemd_unit": unit,
        }

    def _discover_docker(self, network_mode: str) -> dict:
        st = self._state()
        container = {
            "Id": "a" * 64, "Names": ["/grafana"], "Image": "grafana/grafana:11", "State": "running",
            "Status": "Up", "Ports": [{"PrivatePort": 3000, "Type": "tcp"}],
        }
        inspect = {"State": {"Status": "running", "Pid": 0}, "HostConfig": {"NetworkMode": network_mode}}
        with mock.patch.object(st.docker, "is_available", return_value=True), mock.patch.object(
            st.docker, "list_containers", return_value=[container]
        ), mock.patch.object(st.docker, "inspect_container", return_value=inspect), mock.patch.object(
            st, "_scan_listening_sockets", return_value=[]
        ), mock.patch("os.path.isdir", return_value=False):
            return st.discover_services_once()[0]

    def test_unpublished_container_has_no_web_endpoint(self) -> None:
        self.assertIsNone(self._discover_docker("proxy_default")["web"])
        self.assertEqual(self._discover_docker("host")["web"]["port"], 3000)

    def test_probe_uses_the_bind_address(self) -> None:
        self.assertEqual(vmmon_agent.probe_host_for_bind("0.0.0.0"), "127.0.0.1")
        self.assertEqual(vmmon_agent.probe_host_for_bind("::"), "127.0.0.1")
        self.assertEqual(vmmon_agent.probe_host_for_bind("::1"), "::1")
        self.assertEqual(vmmon_agent.probe_host_for_bind("10.0.0.5"), "10.0.0.5")
        svc = {
            "id": "process:x", "category": "database", "source": "process", "web": None,
            "ports": [{"port": 5432, "host_port": 5432, "proto": "tcp", "bind": "10.0.0.5"}],
        }
        with mock.patch.object(vmmon_agent, "probe_tcp_port", return_value={"ok": True}) as probe:
            self._state()._probe_single_service(svc)
        self.assertEqual(probe.call_args[1]["host"], "10.0.0.5")

    def _discover_units(self, returncode: int, stdout: str) -> set:
        st = self._state()
        listeners = [
            self._listener(3100, "myapp", "myapp.service"),
            self._listener(3200, "gostartup", "google-startup-scripts.service"),
            self._listener(3300, "cronapp", "cron.service"),
            self._listener(53, "resolver", "systemd-resolved.service"),
        ]
        result = mock.Mock(returncode=returncode, stdout=stdout, stderr="")
        with mock.patch.object(st.docker, "is_available", return_value=False), mock.patch.object(
            st, "_scan_listening_sockets", return_value=listeners
        ), mock.patch("os.path.isdir", return_value=True), mock.patch("subprocess.run", return_value=result):
            return {p["port"] for s in st.discover_services_once() for p in s["ports"]}

    def test_listeners_of_launchers_and_user_units_are_reported(self) -> None:
        units = "\n".join(
            "{} loaded active running x".format(u)
            for u in ("google-startup-scripts.service", "cron.service", "systemd-resolved.service")
        )
        self.assertEqual(self._discover_units(0, units), {3100, 3200, 3300})

    def test_failed_unit_listing_does_not_reclassify_everything(self) -> None:
        self.assertEqual(self._discover_units(1, ""), set())

    def test_docker_list_failure_reuses_last_services_up_to_3_cycles(self) -> None:
        st = self._state()
        container = {
            "Id": "b" * 64, "Names": ["/redis"], "Image": "redis:7", "State": "running",
            "Status": "Up", "Ports": [{"PrivatePort": 6379, "PublicPort": 6379, "Type": "tcp", "IP": "127.0.0.1"}],
        }
        inspect = {"State": {"Status": "running", "Pid": 0}, "HostConfig": {"NetworkMode": "bridge"}}
        with mock.patch.object(st.docker, "is_available", return_value=True), mock.patch.object(
            st.docker, "inspect_container", return_value=inspect
        ), mock.patch.object(st, "_scan_listening_sockets", return_value=[]), mock.patch(
            "os.path.isdir", return_value=False
        ):
            with mock.patch.object(st.docker, "list_containers", return_value=[container]):
                self.assertEqual([s["id"] for s in st.discover_services_once()], ["docker:redis"])

            # 1..3 consecutive failures reuse the previous Docker list
            with mock.patch.object(st.docker, "list_containers", side_effect=RuntimeError("socket timeout")):
                for _ in range(3):
                    self.assertEqual([s["id"] for s in st.discover_services_once()], ["docker:redis"])
                # 4th consecutive failure clears stale Docker services
                self.assertEqual(st.discover_services_once(), [])

            # Recovery restores services; a genuine empty list clears immediately
            with mock.patch.object(st.docker, "list_containers", return_value=[container]):
                self.assertEqual([s["id"] for s in st.discover_services_once()], ["docker:redis"])
            with mock.patch.object(st.docker, "list_containers", return_value=[]):
                self.assertEqual(st.discover_services_once(), [])

    def test_docker_ping_failure_reuses_cache_while_socket_exists_and_clears_when_missing(self) -> None:
        st = self._state()
        container = {
            "Id": "c" * 64, "Names": ["/caddy"], "Image": "caddy:2", "State": "running",
            "Status": "Up", "Ports": [{"PrivatePort": 80, "PublicPort": 80, "Type": "tcp", "IP": "0.0.0.0"}],
        }
        inspect = {"State": {"Status": "running", "Pid": 0}, "HostConfig": {"NetworkMode": "bridge"}}
        with tempfile.TemporaryDirectory() as td:
            sock_file = os.path.join(td, "docker.sock")
            with open(sock_file, "wb") as f:
                f.write(b"")
            st.docker.socket_path = sock_file

            with mock.patch.object(st.docker, "inspect_container", return_value=inspect), mock.patch.object(
                st, "_scan_listening_sockets", return_value=[]
            ), mock.patch("os.path.isdir", return_value=False):
                # Seed cache via healthy discovery
                with mock.patch.object(st.docker, "is_available", return_value=True), mock.patch.object(
                    st.docker, "list_containers", return_value=[container]
                ):
                    self.assertEqual([s["id"] for s in st.discover_services_once()], ["docker:caddy"])

                # Socket exists, /_ping fails (is_available -> False): reuse for 3 cycles, clear on 4th
                with mock.patch.object(vmmon_agent.socket, "AF_UNIX", 1, create=True), mock.patch.object(
                    st.docker, "_request", side_effect=OSError("ping timeout")
                ) as req_mock:
                    for _ in range(3):
                        self.assertEqual([s["id"] for s in st.discover_services_once()], ["docker:caddy"])
                    self.assertEqual(st.discover_services_once(), [])
                    self.assertEqual(req_mock.call_count, 4)
                    req_mock.assert_called_with("GET", "/_ping", timeout=2.0)

                # Re-seed cache, then remove socket file: must clear immediately on 1st cycle
                with mock.patch.object(st.docker, "is_available", return_value=True), mock.patch.object(
                    st.docker, "list_containers", return_value=[container]
                ):
                    self.assertEqual([s["id"] for s in st.discover_services_once()], ["docker:caddy"])
                os.remove(sock_file)
                self.assertEqual(st.discover_services_once(), [])

    def test_frpc_and_npc_clients_have_no_default_web_endpoint(self) -> None:
        frpc = vmmon_agent.match_fingerprint(unit="frpc.service", cmdline="/usr/bin/frpc -c /etc/frp/frpc.toml")
        self.assertTrue(frpc["matched"])
        self.assertEqual(frpc["kind"], "frpc")
        self.assertIsNone(frpc["web"])

        frps = vmmon_agent.match_fingerprint(unit="frps.service")
        self.assertTrue(frps["matched"])
        self.assertEqual(frps["kind"], "frp")
        self.assertEqual(frps["web"]["port"], 7500)

        npc = vmmon_agent.match_fingerprint(unit="npc.service", cmdline="/usr/bin/npc -server=1.2.3.4:8024")
        self.assertTrue(npc["matched"])
        self.assertEqual(npc["kind"], "npc")
        self.assertIsNone(npc["web"])

        nps = vmmon_agent.match_fingerprint(unit="nps.service")
        self.assertTrue(nps["matched"])
        self.assertEqual(nps["kind"], "nps")
        self.assertEqual(nps["web"]["port"], 8080)

    def test_docker_intentional_stop_vs_oom_and_crash(self) -> None:
        st = self._state()
        containers = [
            {"Id": "1" * 64, "Names": ["/stopped-sigterm"], "Image": "alpine:3", "State": "exited", "Status": "Exited (143)", "Ports": []},
            {"Id": "2" * 64, "Names": ["/stopped-sigkill"], "Image": "alpine:3", "State": "exited", "Status": "Exited (137)", "Ports": []},
            {"Id": "3" * 64, "Names": ["/oom-killed"], "Image": "alpine:3", "State": "exited", "Status": "Exited (137)", "Ports": []},
            {"Id": "4" * 64, "Names": ["/crashed"], "Image": "alpine:3", "State": "exited", "Status": "Exited (1)", "Ports": []},
        ]
        inspects = {
            "1" * 64: {"State": {"Status": "exited", "ExitCode": 143, "OOMKilled": False, "Pid": 0}, "HostConfig": {"NetworkMode": "bridge"}},
            "2" * 64: {"State": {"Status": "exited", "ExitCode": 137, "OOMKilled": False, "Pid": 0}, "HostConfig": {"NetworkMode": "bridge"}},
            "3" * 64: {"State": {"Status": "exited", "ExitCode": 137, "OOMKilled": True, "Pid": 0}, "HostConfig": {"NetworkMode": "bridge"}},
            "4" * 64: {"State": {"Status": "exited", "ExitCode": 1, "OOMKilled": False, "Pid": 0}, "HostConfig": {"NetworkMode": "bridge"}},
        }
        with mock.patch.object(st.docker, "is_available", return_value=True), mock.patch.object(
            st.docker, "list_containers", return_value=containers
        ), mock.patch.object(st.docker, "inspect_container", side_effect=lambda cid: inspects[cid]), mock.patch.object(
            st, "_scan_listening_sockets", return_value=[]
        ), mock.patch("os.path.isdir", return_value=False):
            svcs = {s["name"]: s["health"] for s in st.discover_services_once()}
            self.assertEqual(svcs, {
                "stopped-sigterm": "stopped",
                "stopped-sigkill": "stopped",
                "oom-killed": "down",
                "crashed": "down",
            })
            # Re-verify across run_health_checks_once as well
            st.run_health_checks_once()
            after = {s["name"]: s["health"] for s in st.get_services()["services"]}
            self.assertEqual(after, svcs)

    def test_systemd_without_tcp_port_has_no_web_endpoint_and_is_not_down(self) -> None:
        st = self._state()
        list_res = mock.Mock(returncode=0, stdout="1panel-agent.service loaded active running 1Panel Agent\n", stderr="")
        show_res = mock.Mock(
            returncode=0,
            stdout="Id=1panel-agent.service\nMainPID=0\nActiveState=active\nSubState=running\nActiveEnterTimestampMonotonic=0\n",
            stderr="",
        )
        with mock.patch.object(st.docker, "is_available", return_value=False), mock.patch.object(
            st, "_scan_listening_sockets", return_value=[]
        ), mock.patch("os.path.isdir", return_value=True), mock.patch(
            "subprocess.run", side_effect=[list_res, show_res]
        ):
            svcs = st.discover_services_once()
            self.assertEqual(len(svcs), 1)
            self.assertEqual(svcs[0]["id"], "systemd:1panel-agent")
            self.assertIsNone(svcs[0]["web"])
            st.run_health_checks_once()
            after = st.get_services()["services"][0]
            self.assertEqual(after["health"], "healthy")

    def test_resolve_web_ignores_udp_and_defers_ambiguous_multi_port_to_probe(self) -> None:
        # Only UDP ports -> None
        fp_udp_only = vmmon_agent.match_fingerprint(
            image="lscr.io/linuxserver/qbittorrent:latest",
            ports=[{"port": 6881, "host_port": 6881, "proto": "udp", "bind": "0.0.0.0"}],
        )
        self.assertIsNone(fp_udp_only["web"])

        # UDP peer port + single TCP web port -> uses the single TCP port
        fp_udp_and_one_tcp = vmmon_agent.match_fingerprint(
            image="lscr.io/linuxserver/qbittorrent:latest",
            ports=[
                {"port": 6881, "host_port": 6881, "proto": "udp", "bind": "0.0.0.0"},
                {"port": 8090, "host_port": 8090, "proto": "tcp", "bind": "0.0.0.0"},
            ],
        )
        self.assertEqual(fp_udp_and_one_tcp["web"]["port"], 8090)

        # Multiple non-default TCP ports -> None so probe finds the real HTTP port (8090)
        ports_multi = [
            {"port": 6881, "host_port": 6881, "proto": "tcp", "bind": "0.0.0.0"},
            {"port": 8090, "host_port": 8090, "proto": "tcp", "bind": "0.0.0.0"},
        ]
        fp_multi = vmmon_agent.match_fingerprint(
            image="lscr.io/linuxserver/qbittorrent:latest",
            ports=ports_multi,
        )
        self.assertIsNone(fp_multi["web"])

        st = self._state()
        svc = {
            "id": "docker:qb",
            "category": "app",
            "source": "docker",
            "web": None,
            "ports": ports_multi,
        }
        def fake_http(scheme, port, path="/", host="127.0.0.1", timeout=3.0):
            if scheme == "http" and port == 8090:
                return {"ok": True, "code": 200, "latency_ms": 5.0}
            return {"ok": False, "code": None, "latency_ms": 1.0}

        with mock.patch.object(vmmon_agent, "probe_http_endpoint", side_effect=fake_http):
            _, chk, probed = st._probe_single_service(svc)
        self.assertTrue(chk["ok"])
        self.assertEqual(probed[("docker:qb", 8090)][0]["port"], 8090)

        # Database with multiple non-default TCP ports keeps first TCP port (probe skips database/cache)
        fp_es = vmmon_agent.match_fingerprint(
            image="elasticsearch:8",
            ports=[
                {"port": 19200, "host_port": 19200, "proto": "tcp", "bind": "127.0.0.1"},
                {"port": 19300, "host_port": 19300, "proto": "tcp", "bind": "127.0.0.1"},
            ],
        )
        self.assertEqual(fp_es["web"]["port"], 19200)

    def test_d2_companion_tools_exporters_and_cmdline_url_stripping(self) -> None:
        me = vmmon_agent.match_fingerprint(image="mongo-express:1.0", ports=[{"port": 8081, "host_port": 8081, "proto": "tcp"}])
        self.assertEqual((me["matched"], me["kind"], me["category"], me["web"]["port"]), (True, "mongo-express", "app", 8081))

        rc = vmmon_agent.match_fingerprint(image="rediscommander/redis-commander:latest", ports=[{"port": 8081, "host_port": 8081, "proto": "tcp"}])
        self.assertEqual((rc["matched"], rc["kind"], rc["category"], rc["web"]["port"]), (True, "redis-commander", "app", 8081))

        ri = vmmon_agent.match_fingerprint(image="redis/redisinsight:latest", ports=[{"port": 5540, "host_port": 5540, "proto": "tcp"}])
        self.assertEqual((ri["matched"], ri["kind"], ri["category"], ri["web"]["port"]), (True, "redisinsight", "app", 5540))

        lk = vmmon_agent.match_fingerprint(image="grafana/loki:3.0")
        self.assertEqual((lk["matched"], lk["kind"], lk["category"], lk["web"]), (True, "loki", "monitoring", None))

        pt = vmmon_agent.match_fingerprint(image="grafana/promtail:3.0")
        self.assertEqual((pt["matched"], pt["kind"], pt["category"], pt["web"]), (True, "promtail", "monitoring", None))

        gr = vmmon_agent.match_fingerprint(image="gitea/act_runner:latest")
        self.assertEqual((gr["matched"], gr["kind"], gr["category"], gr["web"]), (True, "gitea-runner", "app", None))
        gr2 = vmmon_agent.match_fingerprint(unit="gitea-runner.service")
        self.assertEqual((gr2["matched"], gr2["kind"], gr2["category"], gr2["web"]), (True, "gitea-runner", "app", None))

        # Exporters (other than node-exporter) are unmatched monitoring exporters with no web
        re_exp = vmmon_agent.match_fingerprint(image="oliver006/redis_exporter:v1.58", process="redis_exporter")
        self.assertEqual((re_exp["matched"], re_exp["kind"], re_exp["category"], re_exp["web"]), (False, "exporter", "monitoring", None))
        pg_exp = vmmon_agent.match_fingerprint(unit="postgres-exporter.service")
        self.assertEqual((pg_exp["matched"], pg_exp["kind"], pg_exp["category"], pg_exp["web"]), (False, "exporter", "monitoring", None))

        # URLs in cmdline must not misidentify an app as redis/postgres/mysql
        app_with_url = vmmon_agent.match_fingerprint(
            process="myworker",
            cmdline="myworker --broker redis://127.0.0.1:6379/0 --db postgres://u:p@db/app",
            ports=[{"port": 8125, "host_port": 8125, "proto": "tcp"}],
        )
        self.assertFalse(app_with_url["matched"])
        self.assertEqual(app_with_url["kind"], "unknown")

        # Existing core fingerprints stay unchanged
        self.assertEqual(vmmon_agent.match_fingerprint(image="redis:7")["kind"], "redis")
        self.assertEqual(vmmon_agent.match_fingerprint(image="mongo:7")["kind"], "mongodb")
        self.assertEqual(vmmon_agent.match_fingerprint(image="grafana/grafana:11")["kind"], "grafana")
        self.assertEqual(vmmon_agent.match_fingerprint(image="gitea/gitea:1")["kind"], "gitea")
        ne = vmmon_agent.match_fingerprint(image="prom/node-exporter:v1.8")
        self.assertEqual((ne["matched"], ne["kind"], ne["category"]), (True, "node-exporter", "monitoring"))

    def test_r10_manual_service_ids_unique_stable_and_validate_explicit_duplicates(self) -> None:
        # 1. Single unique manual service keeps legacy ID 'manual:api'
        st_single = vmmon_agent.AgentState({
            "port": 9527,
            "manual_services": [{"name": "API", "port": 8080}],
        })
        svcs = st_single._discover_manual_services()
        self.assertEqual([s["id"] for s in svcs], ["manual:api"])

        # 2. Same name on different ports -> unique, order-independent IDs
        st_ab = vmmon_agent.AgentState({
            "port": 9527,
            "manual_services": [
                {"name": "API", "port": 8080},
                {"name": "API", "port": 8081},
            ],
        })
        st_ba = vmmon_agent.AgentState({
            "port": 9527,
            "manual_services": [
                {"name": "API", "port": 8081},
                {"name": "API", "port": 8080},
            ],
        })
        by_port_ab = {s["ports"][0]["port"]: s["id"] for s in st_ab._discover_manual_services()}
        by_port_ba = {s["ports"][0]["port"]: s["id"] for s in st_ba._discover_manual_services()}
        self.assertEqual(len(set(by_port_ab.values())), 2)
        self.assertEqual(by_port_ab, by_port_ba)

        # 3. Normalized slug collisions ('My API' vs 'my-api') -> unique IDs
        st_norm = vmmon_agent.AgentState({
            "port": 9527,
            "manual_services": [
                {"name": "My API", "port": 9001},
                {"name": "my-api", "port": 9002},
            ],
        })
        norm_ids = [s["id"] for s in st_norm._discover_manual_services()]
        self.assertEqual(len(set(norm_ids)), 2)

        # 4. Collision with already-discovered service ID
        st_auto_col = vmmon_agent.AgentState({
            "port": 9527,
            "manual_services": [
                {"name": "api", "port": 8080},
                {"id": "docker:nginx", "name": "Nginx Manual", "port": 8088},
            ],
        })
        with self.assertLogs(vmmon_agent.logger, level="ERROR") as logs:
            col_svcs = st_auto_col._discover_manual_services(existing_ids={"manual:api", "docker:nginx"})
        self.assertEqual([s["id"] for s in col_svcs], ["manual:api-8080"])
        self.assertTrue(any("docker:nginx" in m for m in logs.output))

        # 5. Explicit duplicate manual IDs emit a clear configuration error and do not emit duplicates
        st_dup = vmmon_agent.AgentState({
            "port": 9527,
            "manual_services": [
                {"id": "manual:shared", "name": "One", "port": 8080},
                {"id": "manual:shared", "name": "Two", "port": 8081},
            ],
        })
        with self.assertLogs(vmmon_agent.logger, level="ERROR") as logs2:
            dup_svcs = st_dup._discover_manual_services()
        self.assertEqual([s["id"] for s in dup_svcs], ["manual:shared"])
        self.assertTrue(any("manual:shared" in m for m in logs2.output))

    def test_f5_manual_service_conflict_logged_once_across_cycles(self) -> None:
        st_dup = vmmon_agent.AgentState({
            "port": 9527,
            "manual_services": [
                {"id": "manual:shared", "name": "One", "port": 8080},
                {"id": "manual:shared", "name": "Two", "port": 8081},
            ],
        })
        with mock.patch.object(vmmon_agent.logger, "error") as mock_err:
            st_dup._discover_manual_services()
            st_dup._discover_manual_services()
            st_dup._discover_manual_services()
        self.assertEqual(mock_err.call_count, 1)

    def test_r08_initial_port_used_on_first_create_and_preserved_on_existing_config(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            # 1. Default install without --port uses 9527
            cfg_default = os.path.join(td, "default.json")
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = vmmon_agent.main(["--config", cfg_default, "--print-token"])
            self.assertEqual(rc, 0)
            with open(cfg_default, "r", encoding="utf-8") as f:
                self.assertEqual(json.load(f)["port"], 9527)

            # 2. First install with custom --port 19527 persists 19527 in config.json
            cfg_custom = os.path.join(td, "custom.json")
            buf2 = io.StringIO()
            with contextlib.redirect_stdout(buf2):
                rc2 = vmmon_agent.main(["--config", cfg_custom, "--port", "19527", "--print-token"])
            self.assertEqual(rc2, 0)
            self.assertTrue(len(buf2.getvalue().strip()) >= 32)
            with open(cfg_custom, "r", encoding="utf-8") as f:
                self.assertEqual(json.load(f)["port"], 19527)

            # 3. Existing config keeps its port even if --port is passed on upgrade
            buf3 = io.StringIO()
            with contextlib.redirect_stdout(buf3):
                rc3 = vmmon_agent.main(["--config", cfg_custom, "--port", "20000", "--print-token"])
            self.assertEqual(rc3, 0)
            with open(cfg_custom, "r", encoding="utf-8") as f:
                self.assertEqual(json.load(f)["port"], 19527)

            # 4. Out-of-range port on first install fails cleanly
            cfg_bad = os.path.join(td, "bad.json")
            rc4 = vmmon_agent.main(["--config", cfg_bad, "--port", "70000", "--print-token"])
            self.assertNotEqual(rc4, 0)
            self.assertFalse(os.path.exists(cfg_bad))

    def test_d3_agent_action_timeout_is_50s_with_clear_timeout_message(self) -> None:
        import socket as _sock
        import subprocess as _sub

        st = self._state()
        # 1. Docker action uses 50s timeout and returns clear message on timeout
        with mock.patch.object(st.docker, "is_available", return_value=True), mock.patch.object(
            st.docker, "_request", return_value=(204, {}, b"")
        ) as req_ok:
            code, body = st.perform_service_action("docker:web", "restart")
            self.assertEqual(code, 200)
            self.assertTrue(body["ok"])
            self.assertEqual(req_ok.call_args[1]["timeout"], 50.0)

        with mock.patch.object(st.docker, "is_available", return_value=True), mock.patch.object(
            st.docker, "_request", side_effect=_sock.timeout("timed out")
        ):
            code, body = st.perform_service_action("docker:web", "restart")
            self.assertGreaterEqual(code, 500)
            self.assertIn("仍在后台执行", body["error"])
            self.assertIn("状态", body["error"])

        # 2. systemd action uses 50s timeout and returns clear message on TimeoutExpired
        with mock.patch("subprocess.run", return_value=mock.Mock(returncode=0, stdout="", stderr="")) as run_ok:
            code, body = st.perform_service_action("systemd:nginx", "restart")
            self.assertEqual(code, 200)
            self.assertEqual(run_ok.call_args[1]["timeout"], 50.0)

        with mock.patch(
            "subprocess.run", side_effect=_sub.TimeoutExpired(cmd=["systemctl"], timeout=50.0)
        ):
            code, body = st.perform_service_action("systemd:nginx", "restart")
            self.assertGreaterEqual(code, 500)
            self.assertIn("仍在后台执行", body["error"])
            self.assertIn("状态", body["error"])

    def test_e7_process_ids_sorted_by_lowest_port_and_remembered(self) -> None:
        st = self._state()
        l_high = {
            "port": 4101, "host_port": 4101, "proto": "tcp", "bind": "0.0.0.0",
            "inode": 1, "pid": 101, "comm": "worker", "cmdline": "worker --port 4101",
            "docker_id": None, "systemd_unit": None,
        }
        l_low = {
            "port": 4100, "host_port": 4100, "proto": "tcp", "bind": "0.0.0.0",
            "inode": 2, "pid": 102, "comm": "worker", "cmdline": "worker --port 4100",
            "docker_id": None, "systemd_unit": None,
        }
        # Even when port 4101 appears first in scan order, lowest port (4100) gets 'worker' and 4101 gets 'worker-4101'
        svcs1 = st._discover_process_services([l_high, l_low], set(), None, 100.0)
        by_port1 = {s["ports"][0]["host_port"]: s["id"] for s in svcs1}
        self.assertEqual(by_port1, {4100: "process:worker", 4101: "process:worker-4101"})

        # When port 4100 stops, port 4101 keeps its remembered ID 'process:worker-4101'
        svcs2 = st._discover_process_services([l_high], set(), None, 105.0)
        self.assertEqual([s["id"] for s in svcs2], ["process:worker-4101"])

    def test_e8_invalid_check_interval_falls_back_to_default(self) -> None:
        self.assertEqual(vmmon_agent.parse_check_interval({"check_interval": "not-a-number"}), 10.0)
        self.assertEqual(vmmon_agent.parse_check_interval({"check_interval": None}), 10.0)
        self.assertEqual(vmmon_agent.parse_check_interval({"check_interval": -5}), 10.0)
        self.assertEqual(vmmon_agent.parse_check_interval({"check_interval": "15"}), 15.0)

        st = vmmon_agent.AgentState({"port": 9527, "check_interval": "bad-text"})
        st.stop_event.set()
        # Neither loop should raise ValueError when check_interval is non-numeric
        st._discovery_loop()
        st._health_check_loop()

    def test_e9_parse_proc_mounts_skips_network_drives(self) -> None:
        sample = "\n".join([
            "/dev/sda1 / ext4 rw,relatime 0 0",
            "//10.0.0.2/share /mnt/smb cifs rw 0 0",
            "//10.0.0.2/share3 /mnt/smb3 smb3 rw 0 0",
            "//10.0.0.2/old /mnt/smbfs smbfs rw 0 0",
            "10.0.0.3:/export /mnt/nfs nfs4 rw 0 0",
            "10.0.0.3:/export2 /mnt/nfs3 nfs rw 0 0",
        ])
        mounts = vmmon_agent.parse_proc_mounts(sample)
        self.assertEqual([m["mount"] for m in mounts], ["/"])

    def test_e10_escaped_systemd_unit_names_allowed_for_logs_and_actions(self) -> None:
        st = self._state()
        ok_proc = mock.Mock(returncode=0, stdout="line1\n", stderr="")
        for unit in (r"a\x2db", "app:v1", r"foo\x2dbar@1:2"):
            with mock.patch("subprocess.run", return_value=ok_proc):
                code_l, body_l = st.get_service_logs("systemd:" + unit, lines=10)
                self.assertEqual(code_l, 200, f"logs failed for {unit}: {body_l}")
                code_a, body_a = st.perform_service_action("systemd:" + unit, "restart")
                self.assertEqual(code_a, 200, f"action failed for {unit}: {body_a}")
        # Leading '-' or shell metacharacters still rejected
        for bad in ("-evil", r"\x2dlead", "foo;bar"):
            code_l, _ = st.get_service_logs("systemd:" + bad, lines=10)
            self.assertEqual(code_l, 400)
            code_a, _ = st.perform_service_action("systemd:" + bad, "restart")
            self.assertEqual(code_a, 400)


if __name__ == "__main__":
    unittest.main()
