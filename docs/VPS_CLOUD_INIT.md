# IONOS VPS & Cloud-Init Setup Guide (Ubuntu 26.04 + Docker)

Provision an isolated, HTTPS-fronted Docker host on **IONOS VPS (Ubuntu 26.04 + Docker)** that **Google AI Studio** and **SERVANT** can control safely to deploy all 9 runtime templates, run dynamic ZIP plugin checks, and capture repeatable benchmarks.

---

## 1. Control Plane Architecture (How AI Studio Controls the VPS)

Never expose Docker's TCP socket (`2375`/`2376`) or raw SSH password authentication to the public internet. Use one of two control patterns:

1. **HTTPS Webhook / Runner Agent (Push — Coolify or Custom Runner):**
   - Run **Coolify v4+** (or a minimal runner daemon bound to `127.0.0.1`) behind **Traefik** or **Caddy** with automatic Let's Encrypt TLS.
   - Register the Coolify deploy webhook URL + Bearer token in **SERVANT Studio → Coolify Deploy → Coolify Webhooks**.
   - AI Studio Next.js API routes (`/api/coolify/deploy`) dispatch authenticated `POST` requests server-side without ever exposing tokens in `NEXT_PUBLIC_*` variables.
2. **Pull-Based Job Worker (Zero Inbound Control Ports):**
   - Run a small worker container on the VPS that polls a shared queue or database for benchmark/deploy jobs and writes results back, eliminating inbound control ports completely.

---

## 2. Reverse Proxy & Docker Firewall Rules

* **Wildcard HTTPS (`*.bench.yourdomain.com`):** Point wildcard DNS to your IONOS VPS IP so Traefik/Caddy provisions TLS for every deployed runtime (`https://go-fiber.bench.yourdomain.com`). This prevents mixed-content iframe blocks in web previews.
* **Docker Bypasses `ufw`:** Publishing `-p 8080:8080` binds `0.0.0.0:8080` directly in iptables, bypassing `ufw`.
  * **Rule:** Use `expose: ["3000"]` (as all SERVANT Compose stacks do) on an internal Docker network (`bench-net` or Coolify's network), or bind explicitly to `127.0.0.1:PORT:PORT`.

---

## 3. Production `cloud-init.yaml` Template

Paste this into the IONOS **Cloud-Init** box during Ubuntu 26.04 + Docker provisioning (replace `<YOUR_SSH_PUBLIC_KEY>`):

```yaml
#cloud-config
package_update: true
package_upgrade: true

packages:
  - ufw
  - fail2ban
  - jq
  - git
  - curl
  - sysstat
  - unattended-upgrades

users:
  - name: deploy
    groups: [sudo, docker]
    shell: /bin/bash
    sudo: ["ALL=(ALL) NOPASSWD:ALL"]
    ssh_authorized_keys:
      - <YOUR_SSH_PUBLIC_KEY>

write_files:
  - path: /etc/ssh/sshd_config.d/99-hardening.conf
    permissions: "0644"
    content: |
      PermitRootLogin no
      PasswordAuthentication no
      KbdInteractiveAuthentication no
      MaxAuthTries 3

  - path: /etc/docker/daemon.json
    permissions: "0644"
    content: |
      {
        "live-restore": true,
        "features": { "buildkit": true },
        "log-driver": "json-file",
        "log-opts": {
          "max-size": "10m",
          "max-file": "3"
        },
        "default-ulimits": {
          "nofile": { "Name": "nofile", "Hard": 65536, "Soft": 65536 }
        }
      }

  - path: /etc/cron.daily/docker-bench-cleanup
    permissions: "0755"
    content: |
      #!/bin/bash
      docker container prune -f --filter "until=12h" >/dev/null 2>&1
      docker builder prune -f --keep-storage=10GB >/dev/null 2>&1

runcmd:
  - systemctl enable --now docker
  - systemctl restart docker
  - systemctl reload ssh || systemctl restart ssh

  - ufw default deny incoming
  - ufw default allow outgoing
  - ufw allow OpenSSH
  - ufw allow 80/tcp
  - ufw allow 443/tcp
  - ufw --force enable
  - systemctl enable --now fail2ban

  - |
    ARCH=$(dpkg --print-architecture)
    if [ "$ARCH" = "amd64" ]; then
      curl -fsSL https://github.com/sharkdp/hyperfine/releases/download/v1.19.0/hyperfine_1.19.0_amd64.deb -o /tmp/hf.deb && dpkg -i /tmp/hf.deb && rm /tmp/hf.deb
      curl -fsSL https://github.com/hatoo/oha/releases/latest/download/oha-linux-amd64 -o /usr/local/bin/oha && chmod +x /usr/local/bin/oha
    fi

  - docker network create bench-net || true
  - mkdir -p /opt/bench-runner && chown -R deploy:deploy /opt/bench-runner
```

Verify provisioning after first boot:

```bash
cloud-init status --wait
sudo tail -n 50 /var/log/cloud-init-output.log
```

---

## 4. Accurate VPS Benchmarking Checklist

1. **Sequential Execution:** Run one runtime benchmark at a time (e.g., `VARIANT=all REQUESTS=200 ./scripts/benchmark.sh`).
2. **Core Pinning & Zero Swap Skew:** Pin the System Under Test with `--cpuset-cpus="0-1"` and set `--memory-swap` equal to `--memory` (`docker run --memory=128m --memory-swap=128m`). Pin HTTP load tools (`oha`) to separate cores on 4+ vCPU nodes.
3. **Check CPU Steal (`%st`):** Sample `mpstat 1 5` during runs. Discard or re-run any sample where `%steal` exceeds `1.5%`.
4. **Warmup Before Measurement:** Allow JIT runtimes (Node.js V8, FrankenPHP ZTS) a warmup pass before recording `p50`/`p95` latency and RSS memory.
5. **Run Full Plugin Smoke Suite:** Validate all 9 templates against Docker Engine before shipping:

```bash
export ADMIN_TOKEN="$(openssl rand -hex 32)"
VARIANT=all MODE=docker ./scripts/test-plugins.sh
```
