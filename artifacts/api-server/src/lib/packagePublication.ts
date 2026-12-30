type Publication = {
  status: string;
  isActive: boolean;
  countdownEnabled?: boolean | null;
  countdownExpiry?: string | null;
  countdownAction?: string | null;
};

export function isPublishedPackage(pkg: Pick<Publication, "status" | "isActive">) {
  return pkg.status === "active" && pkg.isActive === true;
}

export function isRegistrationClosed(pkg: Pick<Publication, "countdownEnabled" | "countdownExpiry">, now = Date.now()) {
  return !!pkg.countdownEnabled && !!pkg.countdownExpiry && Date.parse(pkg.countdownExpiry) <= now;
}

// A closed badge keeps an informational page visible without reopening registration.
export function isListedPackage(pkg: Publication) {
  return isPublishedPackage(pkg) && (!isRegistrationClosed(pkg) ||
    pkg.countdownAction === "show_closed_badge" || pkg.countdownAction === "both");
}
