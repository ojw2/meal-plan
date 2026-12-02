import { z } from "zod";

// Only the fields we read. Spoonacular adds fields freely, so objects are loose.

export const parsedIngredientSchema = z.looseObject({
  id: z.number().nullish(),
  original: z.string().nullish(),
  name: z.string().nullish(),
  amount: z.number().nullish(),
  unit: z.string().nullish(),
  unitShort: z.string().nullish(),
  aisle: z.string().nullish(),
});

export const parseIngredientsSchema = z.array(parsedIngredientSchema);

export type ParsedIngredient = z.infer<typeof parsedIngredientSchema>;
