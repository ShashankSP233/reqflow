module.exports = {
  apps: [
    {
      name: "reqflow-api",
      script: "D:/reqflow/artifacts/api-server/node_modules/tsx/dist/cli.mjs",
      args: "D:/reqflow/artifacts/api-server/src/index.ts",
      cwd: "D:/reqflow",
      interpreter: "C:/Program Files/nodejs/node.exe",
      env: {
        PORT: "8080",
        NODE_ENV: "production"
      },
      autorestart: true,
      watch: false
    },
    {
      name: "reqflow-web",
      script: "D:/reqflow/artifacts/requisition/node_modules/vite/bin/vite.js",
      args: "preview --config D:/reqflow/artifacts/requisition/vite.config.ts --host 0.0.0.0",
      cwd: "D:/reqflow",
      interpreter: "C:/Program Files/nodejs/node.exe",
      env: {
        PORT: "21455",
        BASE_PATH: "/",
        API_PORT: "8080",
        NODE_ENV: "production"
      },
      autorestart: true,
      watch: false
    }
  ]
};
