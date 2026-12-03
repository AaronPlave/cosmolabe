import { mount } from 'svelte';
import App from './App.svelte';
import './app.css';
import { setSceneHooks } from './lib/loader';
import { imageryProviderRegistration } from './lib/mission-plugins';
import { createTrekImageryProvider, trekSupportsBody } from './imagery-providers/trek';
import { createCtxImageryProvider, createGibsImageryProvider } from './imagery-providers/independent';

setSceneHooks({ rendererPlugins: [
  imageryProviderRegistration('nasa-trek', createTrekImageryProvider,
    universe => universe.getAllBodies().some(body => trekSupportsBody(body.name))),
  imageryProviderRegistration('nasa-gibs', createGibsImageryProvider, universe => !!universe.getBody('Earth')),
  imageryProviderRegistration('murray-lab-ctx', createCtxImageryProvider, universe => !!universe.getBody('Mars')),
] });

const app = mount(App, { target: document.getElementById('app')! });

export default app;
