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
COPY config.example.yaml ./

# 镜像里要有一份完整的 config.yaml（设置页依赖它把所有字段回填出来，缺文件会导致
# 前端拿到 undefined），但示例里的 api-key 是公开默认值，不能跟着烤进镜像：
# 去掉 api-key 行后再生成，没配 CHATGPT2API_AUTH_KEY 的实例会直接报错退出，
# 而不是用公开密钥启动。
RUN grep -v '^api-key:' config.example.yaml > config.yaml

ENV PORT=80
EXPOSE 80

CMD ["./chatgpt2api"]
