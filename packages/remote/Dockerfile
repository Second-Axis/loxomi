# The remote access relay with its page, from the directory build-relay.ts wrote:
#   bun packages/remote/scripts/build-relay.ts
#   docker build -f packages/remote/Dockerfile -t lm-relay packages/remote/dist-relay
#   docker run --env-file relay.env -p 127.0.0.1:8787:8787 lm-relay
# relay.env holds the relay settings in docs/REMOTE-HOSTING.md. Put TLS in front, and run exactly one instance.
FROM oven/bun:1.3.11-slim
WORKDIR /relay
COPY relay.js ./
COPY page ./page
ENV REMOTE_HOST=0.0.0.0 PORT=8787 REMOTE_WEB_DIR=/relay/page
USER bun
EXPOSE 8787
CMD ["bun", "relay.js"]
