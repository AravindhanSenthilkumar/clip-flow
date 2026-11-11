# Clipflow Studio frontend

This Angular app is the browser UI for the local FastAPI service. For setup, backend configuration, OAuth, and run commands, see the [project README](../README.md).

From this directory:

```sh
npm install
npm start
```

The development server serves the app at <http://127.0.0.1:4200> and proxies `/api` requests to the backend at `http://127.0.0.1:8000`.

Create a production build with `npm run build`.
