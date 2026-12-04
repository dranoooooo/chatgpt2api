FROM --platform=$BUILDPLATFORM golang:1.26-alpine AS build

ARG TARGETOS
ARG TARGETARCH

WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -o /chatgpt2api .


FROM alpine:3.22 AS app

RUN apk add --no-cache ca-certificates tzdata

WORKDIR /app

COPY --from=build /chatgpt2api ./
COPY web ./web
COPY VERSION ./

# 不要把 config.example.yaml 烤成 config.yaml：示例里的 api-key 是公开默认值，
# 一旦进镜像，忘记设 CHATGPT2API_AUTH_KEY 的实例就会用这个默认密钥启动。
# 现在缺少密钥时 config.Load 直接报错退出，这是期望行为。

ENV PORT=80
EXPOSE 80

CMD ["./chatgpt2api"]
