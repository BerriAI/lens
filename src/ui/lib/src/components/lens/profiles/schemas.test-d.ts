import { describe, expectTypeOf, test } from "vitest";
import type { z } from "zod";
import type * as Wire from "../../../lib/http/worker";
import type {
  detailSchema,
  flowSchema,
  matrixSchema,
  overviewSchema,
  previewSchema,
  settingsViewSchema,
  taxonomySchema,
  taxonomyViewSchema,
} from "./schemas";

/** Every field name, at every depth, with optionality and value types erased. */
type Shape<T> = T extends readonly (infer Item)[]
  ? Shape<Item>[]
  : T extends object
    ? { [Key in keyof T]-?: Shape<NonNullable<T[Key]>> }
    : unknown;

describe("profile response schemas follow the generated Rust contract", () => {
  test("overview", () => {
    expectTypeOf<z.infer<typeof overviewSchema>>().toExtend<Wire.ProfilesOverview>();
    expectTypeOf<Shape<z.infer<typeof overviewSchema>>>().toEqualTypeOf<Shape<Wire.ProfilesOverview>>();
  });

  test("matrix", () => {
    expectTypeOf<z.infer<typeof matrixSchema>>().toExtend<Wire.ProfilesMatrix>();
    expectTypeOf<Shape<z.infer<typeof matrixSchema>>>().toEqualTypeOf<Shape<Wire.ProfilesMatrix>>();
  });

  test("flow", () => {
    expectTypeOf<z.infer<typeof flowSchema>>().toExtend<Wire.ProfilesFlow>();
    expectTypeOf<Shape<z.infer<typeof flowSchema>>>().toEqualTypeOf<Shape<Wire.ProfilesFlow>>();
  });

  test("detail", () => {
    expectTypeOf<z.infer<typeof detailSchema>>().toExtend<Wire.ProfileDetail>();
    expectTypeOf<Shape<z.infer<typeof detailSchema>>>().toEqualTypeOf<Shape<Wire.ProfileDetail>>();
  });

  test("taxonomy", () => {
    expectTypeOf<z.infer<typeof taxonomySchema>>().toExtend<Wire.Taxonomy>();
    expectTypeOf<Shape<z.infer<typeof taxonomySchema>>>().toEqualTypeOf<Shape<Wire.Taxonomy>>();
    expectTypeOf<z.infer<typeof taxonomyViewSchema>>().toExtend<Wire.TaxonomyView>();
    expectTypeOf<Shape<z.infer<typeof taxonomyViewSchema>>>().toEqualTypeOf<Shape<Wire.TaxonomyView>>();
  });

  test("discovery settings and preview", () => {
    expectTypeOf<z.infer<typeof settingsViewSchema>>().toExtend<Wire.ProfileSettingsView>();
    expectTypeOf<Shape<z.infer<typeof settingsViewSchema>>>().toEqualTypeOf<Shape<Wire.ProfileSettingsView>>();
    expectTypeOf<z.infer<typeof previewSchema>>().toExtend<Wire.DiscoveryPreview>();
    expectTypeOf<Shape<z.infer<typeof previewSchema>>>().toEqualTypeOf<Shape<Wire.DiscoveryPreview>>();
  });
});
