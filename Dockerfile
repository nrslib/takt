# TAKT - Docker環境
# 他の環境でビルド・テストが動作するかを確認するため

FROM node:24-alpine

WORKDIR /app

# コンテナ内のファイルはすべて node ユーザーが持つようにする
RUN chown node:node /app
USER node

# 依存関係のインストール（キャッシュ活用のため先にコピー）
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci

# ソースコードをコピー
COPY --chown=node:node . .

# ビルド
RUN npm run build

# テスト実行
CMD ["npm", "run", "test"]
