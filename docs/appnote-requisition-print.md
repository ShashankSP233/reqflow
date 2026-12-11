# AppNote requisition print access

AppNote embeds Reqflow's generated requisition PDF as Annexure A in its DOCX.
The existing requisition download route still returns its usual ZIP to browser
downloads. A request that includes `Accept: application/pdf` receives the same
generated PDF directly.

## Configure the shared key

Generate a long random value and set it as `APPNOTE_REQFLOW_DOWNLOAD_API_KEY`
in both the Reqflow API server environment and AppNote's `.env`. Keep the value
out of source control and restart both services after setting it.

For example, generate the value with Node.js:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

The key grants access only to `GET /api/requisitions/:id/download`; Reqflow
continues to enforce that the requisition is completed. All other API routes
still require the normal logged-in session. AppNote uses the header
`x-appnote-api-key` and requests the PDF response with `Accept: application/pdf`.

AppNote's `REQFLOW_API_BASE_URL` defaults to
`https://reqflow.dhartidredging.com/api` and can be overridden for a local or
staging Reqflow instance.
