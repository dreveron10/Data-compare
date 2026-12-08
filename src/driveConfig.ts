// Google Cloud project "DRACO Flight Log". Both values are public by design (they ship in the page);
// the OAuth client only accepts sign-ins from the site's own address and localhost:4173, and the API key
// is restricted to those sites and the Google Picker API.
export const GOOGLE_CLIENT_ID = "1084574667226-8t109ipj1qs8je8hjcus01e4rjjvpu69.apps.googleusercontent.com";
export const GOOGLE_API_KEY = "AIzaSyDgZz4VWEhTgdUAncXjiuFXxMiBRJJlxJk";
/** only files this site creates or the user picks: the rest of their Drive stays invisible to it */
export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
/** the folder in the user's Drive that holds the flight log */
export const ROOT_FOLDER = "DRACO Flight Log";
