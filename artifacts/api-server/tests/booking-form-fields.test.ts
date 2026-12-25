import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import {
  isRegistrationField,
  useFormFieldConfig,
  validateRequiredFields,
} from "../../raudah-travels/src/hooks/useFormFieldConfig";

it.each([false, true])("omits profession from registration with settings loaded = %s", (loaded) => {
  const client = new QueryClient();
  if (loaded) {
    client.setQueryData(["admin-booking-form-fields", "public"], {
      fields: ["occupation", "city"].map(fieldName => ({ fieldName, enabled: true, required: true })),
    });
  }

  function CheckRegistration() {
    const config = useFormFieldConfig();
    expect(isRegistrationField("occupation")).toBe(false);
    expect(config("occupation")).toEqual({ visible: false, required: false });
    expect(config("city")).toEqual({ visible: true, required: loaded });
    const fields = ["occupation", "city"];
    expect(validateRequiredFields(config, { city: "Kano" }, fields).valid).toBe(true);
    expect(validateRequiredFields(config, {}, fields).missingFields).toEqual(
      loaded ? [{ field: "city", label: "City" }] : [],
    );
    return null;
  }

  renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(CheckRegistration)));
  client.clear();
});
