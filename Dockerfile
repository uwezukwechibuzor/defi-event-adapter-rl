FROM node:24-bookworm-slim
# placeholder: finalized in Prompt 7
WORKDIR /app
COPY package*.json ./
RUN npm ci --ignore-scripts
COPY . .
CMD ["npm", "run", "verify"]
