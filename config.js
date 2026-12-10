/* Dance looper settings. These values are safe to publish: the client ID is public by design,
   and the API key should be restricted (in Google Cloud) to your GitHub Pages site + the Picker API. */
window.LOOPER_CONFIG = {
  // Google Auth Platform → Clients → your Web client → Client ID
  clientId: 'YOUR_CLIENT_ID.apps.googleusercontent.com',
  // APIs & Services → Credentials → API key (restricted to Google Picker API + your site)
  apiKey: 'YOUR_API_KEY',
  // Project number (Cloud console home page / IAM & Admin → Settings). Digits only.
  projectNumber: 'YOUR_PROJECT_NUMBER',
  // Folder created in My Drive for uploads
  folderName: 'Dance Looper',
};
