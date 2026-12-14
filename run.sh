#!/usr/bin/env bash
set -Eeuo pipefail

APP_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd -- "$APP_DIR"

fail() {
  printf 'Không thể khởi chạy ứng dụng: %s\n' "$1" >&2
  if [[ -t 0 ]]; then
    read -r -p 'Nhấn Enter để đóng cửa sổ này...' _ || true
  fi
  exit 1
}

command -v docker >/dev/null 2>&1 || fail 'chưa cài Docker.'
docker compose version >/dev/null 2>&1 || fail 'Docker Compose chưa sẵn sàng.'
docker info >/dev/null 2>&1 || fail 'Docker chưa chạy hoặc tài khoản hiện tại không có quyền sử dụng Docker.'

stop_services() {
  docker compose stop >/dev/null 2>&1 || true
}

printf 'Đang khởi động ứng dụng...\n'
docker compose build
trap stop_services EXIT
docker compose up -d

APP_URL='http://localhost:5173'
printf 'Ứng dụng đang chạy tại %s\n' "$APP_URL"
printf 'Nhấn Ctrl+C để dừng ứng dụng.\n'

if command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$APP_URL" >/dev/null 2>&1 || true
fi

docker compose logs --follow
