import { modelProviders } from "../lib/http/requests";
import { useQuery } from "@tanstack/react-query";
import { createQueryKeys } from "./queryKeysFactory";

const keys = createQueryKeys("modelProviders");

export const useModelProviders = (enabled: boolean) => {
  return useQuery({
    enabled,
    queryKey: keys.list({}),
    queryFn: modelProviders,
    staleTime: 60 * 60 * 1000,
  });
};
