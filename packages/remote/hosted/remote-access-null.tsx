// The hosted bundle's stand-in for apps/factory-ui/app/remote-access.tsx. Remote access is set up and
// approved only on the Mac (local Settings): its ops (remote-owner*, remote-connector*) are refused
// remotely, and the hosted page must not even contain them. bundle-hosted aliases that module here.
export default function RemoteAccess(): null { return null; }
