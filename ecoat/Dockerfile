# E-coat line module for the plant sim. Build context is the processConfiguration folder (it needs ../src/plan.ts and model.ts for the build step):
#   docker build -f plantsim/Dockerfile -t ecoat-sim .
FROM node:22-slim
WORKDIR /app
COPY plantsim/package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm install --no-save esbuild@0.21.5
COPY src ./src
COPY plantsim/*.mjs plantsim/tags.json ./
RUN mkdir -p lib && npx esbuild src/plan.ts --format=esm --outfile=lib/plan.mjs --log-level=error && npx esbuild src/model.ts --format=esm --outfile=lib/model.mjs --log-level=error
EXPOSE 4870
CMD ["node", "ecoat-sim.mjs", "--port", "4870"]
