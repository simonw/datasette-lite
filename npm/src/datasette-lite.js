import { DatasetteLiteElement } from "./element.js";
export { DatasetteLite, DatasetteLiteElement } from "./element.js";

if (!customElements.get("datasette-lite")) {
  customElements.define("datasette-lite", DatasetteLiteElement);
}
