FROM python:3.12-slim

ARG HOST_UID=1000
ARG HOST_GID=1000

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app/backend

WORKDIR /app

# Install Linux Bluetooth (BlueZ), D-Bus/busctl, rfkill, PipeWire/WirePlumber HFP audio tools, and Android ADB
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        adb \
        bluez \
        dbus \
        pipewire-bin \
        rfkill \
        systemd \
        wireplumber \
    && rm -rf /var/lib/apt/lists/*

# Match host desktop UID/GID (default 1000:1000) so container authenticates cleanly
# with host PipeWire (/run/user/1000/pipewire-0), User D-Bus, and BlueZ system D-Bus.
RUN (groupadd --gid "${HOST_GID}" appgroup || true) \
    && (useradd --uid "${HOST_UID}" --gid "${HOST_GID}" --shell /bin/false --create-home appuser \
        || useradd --shell /bin/false --create-home appuser) \
    && for grp in audio bluetooth netdev plugdev; do \
         if getent group "$grp" >/dev/null 2>&1; then usermod -aG "$grp" appuser; fi; \
       done

COPY backend/requirements.txt /app/backend/requirements.txt
RUN pip install --no-cache-dir --upgrade pip \
    && pip install --no-cache-dir -r /app/backend/requirements.txt

COPY backend /app/backend
COPY data /app/data
COPY eval /app/eval

RUN chown -R "${HOST_UID}:${HOST_GID}" /app

USER appuser

EXPOSE 8000

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
