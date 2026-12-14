FROM node:22-alpine

WORKDIR /app/frontend

COPY frontend/package*.json /app/frontend/
RUN npm ci --no-audit --no-fund

COPY frontend /app/frontend
RUN chown -R node:node /app/frontend

USER node

EXPOSE 5173

CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0", "--port", "5173"]
