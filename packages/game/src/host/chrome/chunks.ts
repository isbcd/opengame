import { Component, createElement, lazy, type CustomComponentPropsWithRef, type ComponentType } from "react";
import { getGameHost } from "../binding.ts";
import type { BoundGameHost } from "../types.ts";

type ImportView<T> = () => Promise<{ default: T }>;

export function lazyWithChunkReload<T extends ComponentType<any>>(importer: ImportView<T>) {
  return preloadableLazyWithChunkReload(importer);
}

export function preloadableLazyWithChunkReload<T extends ComponentType<any>>(importer: ImportView<T>) {
  let loaded: T | undefined;
  let pending: ReturnType<typeof importer> | undefined;
  const preload = () => pending ??= importer().then((module) => {
    loaded = module.default;
    return module;
  }, (error) => {
    pending = undefined;
    throw error;
  });

  // React.lazy retains rejections. Keep one attempt through Suspense retries,
  // then retire it when React commits the error or the product remounts.
  const attempts = new WeakMap<BoundGameHost, ReturnType<typeof lazy<T>>>();
  class View extends Component<CustomComponentPropsWithRef<T>> {
    private readonly host = getGameHost();
    componentDidCatch(error: unknown) {
      attempts.delete(this.host);
      throw error;
    }
    render() {
      if (loaded) return createElement(loaded, this.props);
      let attempt = attempts.get(this.host);
      if (!attempt) {
        attempt = lazy(preload);
        attempts.set(this.host, attempt);
      }
      return createElement(attempt, this.props as CustomComponentPropsWithRef<T>);
    }
  }
  return Object.assign(View, { preload });
}
