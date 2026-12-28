import { useEffect } from "react";
import {
  headTags,
  metadata,
  packagePath,
  site,
  type SearchPackage,
} from "../../../api-server/src/lib/publicMetadata";

export function useRouteMetadata(
  path: string,
  pkg?: SearchPackage,
  detail = false,
  loading = false,
) {
  useEffect(() => {
    // The detail page owns its tags. Keep the initial server tags while fetching it.
    if (!detail && packagePath.test(path)) return;
    if (
      loading &&
      document.querySelector<HTMLLinkElement>('link[rel="canonical"]')
        ?.href === site + path
    )
      return;
    const meta = metadata(path, pkg);
    const template = document.createElement("template");
    template.innerHTML = headTags(meta);
    document.head
      .querySelectorAll("[data-portal]")
      .forEach((el) => el.remove());
    document.title = meta.title;
    template.content.querySelector("title")?.remove();
    document.head.append(template.content);
  }, [path, pkg, detail, loading]);
}
