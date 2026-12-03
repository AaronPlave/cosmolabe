import { mount } from 'svelte';
import App from './App.svelte';
import './app.css';
import { getRenderer, onViewerEvent } from './lib/viewer-state.svelte';
import { createTrekImageryProvider } from './imagery-providers/trek';
import { createCtxImageryProvider, createGibsImageryProvider } from './imagery-providers/independent';

onViewerEvent('load', () => {
  const imagery = getRenderer()?.runtimeImagery;
  if (!imagery || imagery.listProviders().length) return;
  imagery.register(createTrekImageryProvider());
  imagery.register(createGibsImageryProvider());
  imagery.register(createCtxImageryProvider());
});

const app = mount(App, { target: document.getElementById('app')! });

export default app;
