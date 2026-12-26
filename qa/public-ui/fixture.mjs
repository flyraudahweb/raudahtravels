// Browser test only. Neither the fixture nor its fake identity goes into dist/public.
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "../../artifacts/raudah-travels");
const require = createRequire(resolve(root, "package.json"));
const { build } = await import(pathToFileURL(require.resolve("vite")).href);
process.env.BASE_PATH = "/";
await build({
  root,
  configFile: resolve(root, "vite.config.ts"),
  envFile: false,
  logLevel: "error",
  define: { "import.meta.env.VITE_CLERK_PUBLISHABLE_KEY": '"fixture-only"' },
  build: { outDir: resolve(root, "../../tmp/public-ui/build") },
  plugins: [{
    name: "guest-fixture",
    enforce: "pre",
    resolveId(id) { if (id === "@clerk/react") return "\0fixture-clerk"; },
    load(id) {
      if (id !== "\0fixture-clerk") return;
      return `
        import {createElement} from "react";
        const user = window.__testMember ? {id: "fixture-user", fullName:"Test Traveller"} : null;
        export function ClerkProvider({children}){return children}
        export const useUser=()=>({user,isLoaded:true,isSignedIn:!!user});
        export const useClerk=()=>({signOut:()=>{}});
        export const useAuth=()=>({});
        export const UserButton=()=>createElement("button",{"aria-label":"Test account"},"QA");
        export const SignIn=({path,forceRedirectUrl})=>createElement("div",{"data-auth":path,"data-return":forceRedirectUrl},"Test sign in");
        export const SignUp=SignIn;
        export const SignInButton=({children,mode})=>createElement("div",{
          "data-mode":mode,onClick:()=>{const dialog=document.createElement("dialog");
          dialog.textContent="Test sign in";document.body.append(dialog);dialog.showModal();}
        },children);
      `;
    },
  }],
});
