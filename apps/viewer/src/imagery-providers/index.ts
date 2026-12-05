import type * as Declared from './public-types';
import { createTrekImageryProvider } from './trek';
import { createCtxImageryProvider, createGibsImageryProvider } from './independent';

createTrekImageryProvider satisfies typeof Declared.createTrekImageryProvider;
createCtxImageryProvider satisfies typeof Declared.createCtxImageryProvider;
createGibsImageryProvider satisfies typeof Declared.createGibsImageryProvider;

export { createTrekImageryProvider, createCtxImageryProvider, createGibsImageryProvider };
