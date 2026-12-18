import type * as Declared from './public-types';
import { createCommLinkRegistration } from './comm-links';

createCommLinkRegistration satisfies typeof Declared.createCommLinkRegistration;

export { createCommLinkRegistration };
