# The Colab Code runner with its compilers and interpreters. Build from this folder:
#   docker build -t colab-runner packages/runner
# Run it privileged (it creates a sandbox per program, as Piston does):
#   docker run -d --privileged --restart unless-stopped \
#     -e RUNNER_SERVER=https://your-api.example.com -e RUNNER_TOKEN=rt_... colab-runner
# Multi-arch (an ARM machine too): docker buildx build --platform linux/amd64,linux/arm64 ...

FROM golang:1.26-bookworm AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/runner ./cmd/runner

FROM golang:1.26-bookworm AS go

# Node 24 runs TypeScript directly
FROM node:24-bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        python3 gcc g++ libc6-dev openjdk-17-jdk-headless rustc bash ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=go /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:$PATH
COPY --from=build /out/runner /usr/local/bin/runner

# Go's build cache, warmed with the packages programs usually import, so the first Go program doesn't compile
# the standard library. Owned by the compile user (60999), which never runs a program.
RUN mkdir -p /var/runner/cache/go /tmp/warm \
    && printf '%s\n' 'package main' \
        'import ("bufio"; "fmt"; "math"; "os"; "sort"; "strconv"; "strings")' \
        'func main() { r := bufio.NewReader(os.Stdin); var n int; fmt.Fscan(r, &n); s := []int{n}; sort.Ints(s); fmt.Println(strconv.Itoa(s[0]), strings.TrimSpace(" "), math.Abs(-1)) }' \
        > /tmp/warm/main.go \
    && cd /tmp/warm && GOCACHE=/var/runner/cache/go CGO_ENABLED=0 GOTOOLCHAIN=local HOME=/tmp/warm go build -o main main.go \
    && rm -rf /tmp/warm \
    && chown -R 60999:60999 /var/runner/cache \
    && chmod 711 /var/runner

ENV RUNNER_WORKDIR=/var/runner
ENTRYPOINT ["/usr/local/bin/runner"]
