FROM node:20-alpine
WORKDIR /app
RUN npm install --omit=dev ws@8.23.0
COPY index.html server.js ./
ENV PORT=8080
EXPOSE 8080
CMD ["node", "server.js"]
