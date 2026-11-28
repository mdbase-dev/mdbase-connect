import { createElement, use, type ComponentType } from "react";

/** A warm chunk can render synchronously. Early use still suspends on its
 * single in-flight import, with the same component identity in both cases. */
function preloadable<Props extends object>(load: () => Promise<ComponentType<Props>>) {
  let component: ComponentType<Props> | undefined;
  let pending: Promise<ComponentType<Props>> | undefined;
  const preload = () => pending ??= load().then(loaded => component = loaded);
  function Component(props: Props) {
    const Loaded = component ?? use(preload());
    return createElement(Loaded, props);
  }
  return { Component, preload };
}

export const noteWriter = preloadable(() => import("./CodeEditor").then(module => module.CodeEditor));
export const noteProperties = preloadable(() => import("./PropertiesPanel").then(module => module.PropertiesPanel));
