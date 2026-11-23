# E-coat line module for the plant sim. The planner (plan.ts, model.ts) belongs to the MES app, so it comes in as a
# named build context, not a copy. From this folder:
#   docker build --build-context mes_src=<path to isa95-pure-mes/screens/processConfiguration/src> -t ecoat-sim .
FROM node:22-slim
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm install --no-save esbuild@0.21.5
COPY --from=mes_src . ./src
COPY *.mjs tags.json ./
RUN mkdir -p lib && npx esbuild src/plan.ts --format=esm --outfile=lib/plan.mjs --log-level=error && npx esbuild src/model.ts --format=esm --outfile=lib/model.mjs --log-level=error
EXPOSE 4870
CMD ["node", "ecoat-sim.mjs", "--port", "4870"]