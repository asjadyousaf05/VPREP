// Web target — Metro uses this file for Expo web builds.
// For Android/iOS, Metro prefers firebase.native.ts instead.
import { getApps, getApp, initializeApp, type FirebaseApp } from "firebase/app";
import {
  initializeAuth,
  getAuth,
  browserLocalPersistence,
  type Auth,
} from "firebase/auth";

const firebaseConfig = {
  apiKey: process.env.EXPO_PUBLIC_FIREBASE_API_KEY,
  authDomain: process.env.EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID,
  storageBucket: process.env.EXPO_PUBLIC_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.EXPO_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.EXPO_PUBLIC_FIREBASE_APP_ID,
};

const isNewApp = getApps().length === 0;
const firebaseApp: FirebaseApp = isNewApp ? initializeApp(firebaseConfig) : getApp();

// On web, use the browser's localStorage for auth state persistence.
// getReactNativePersistence is not exported by firebase/auth on web builds.
export const firebaseAuth: Auth = isNewApp
  ? initializeAuth(firebaseApp, { persistence: browserLocalPersistence })
  : getAuth(firebaseApp);

export default firebaseApp;
