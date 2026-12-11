// SnapBox — the Google app every copy of SnapBox signs in with.
//
// With a client ID here, people just click "Connect Google Drive": no Google
// Cloud setup. Each person's files still go to their own Drive.
//
// A client ID is public by design, not a password: Google shows it to anyone
// who signs in. SnapBox has no client secret anywhere.
//
// It only works together with the "key" in manifest.json (which fixes the
// extension ID, and so the redirect URI registered with this client).
// Forks: put your own client ID here and your own key in manifest.json, or
// leave this empty so each person adds their own in Settings.
const SNAPBOX_GOOGLE_CLIENT_ID = '381079189656-ubgcspbsjd6asb1eh7ji6m930knpnlq4.apps.googleusercontent.com';

// false while Google hasn't approved (published) this app: only accounts the
// owner added as test users can connect with it, so Settings tells everyone
// else to use their own Google app instead. Set to true once it's published.
const SNAPBOX_GOOGLE_APP_PUBLIC = false;
