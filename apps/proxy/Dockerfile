# Build from apps/proxy:  docker build -t flaremail/proxy .
# From the repository root: docker build -t flaremail/proxy apps/proxy

FROM --platform=$BUILDPLATFORM golang:1.25-alpine AS build
ARG TARGETOS
ARG TARGETARCH
ARG VERSION=dev
WORKDIR /src
ENV CGO_ENABLED=0 GOTOOLCHAIN=local

COPY go.mod go.sum ./
# go.mod replaces go-imap with this patched copy.
COPY third_party ./third_party
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
RUN GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath \
      -ldflags "-s -w -X main.version=${VERSION}" \
      -o /out/flaremail-proxy ./cmd/flaremail-proxy
# The certificate cache. A named volume mounted here starts with this owner.
RUN mkdir -p /out/data

# Static binary, CA certificates and a non-root user (65532), nothing else.
FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/flaremail-proxy /flaremail-proxy
COPY --from=build --chown=65532:65532 /out/data /data
ENV DATA_DIR=/data
VOLUME /data
EXPOSE 993 995 465 587 80
USER 65532:65532
ENTRYPOINT ["/flaremail-proxy"]
