FROM apify/actor-node:24 AS builder

COPY package*.json ./
RUN npm install --include=dev --audit=false

COPY . ./
RUN npm run build

FROM apify/actor-node:24

COPY package*.json ./
RUN npm --quiet set progress=false \
    && npm install --omit=dev --omit=optional --audit=false \
    && echo "Installed npm packages:" \
    && (npm list --omit=dev --all || true)

COPY --from=builder /usr/src/app/dist ./dist
COPY . ./

CMD ["npm", "run", "start:prod", "--silent"]
