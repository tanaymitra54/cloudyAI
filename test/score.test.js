'use strict';

const assert = require('assert');
const { errors, wer, containment, percentile } = require('../bench/score');

assert.strictEqual(wer('What is a hash map?', 'what is a hashmap'), 0);
assert.strictEqual(wer('one two three four', 'one too three'), 0.5); // 1 substitution + 1 deletion
assert.strictEqual(wer('why', ''), 1);
assert.deepStrictEqual(errors('मुझे बताइए', 'मुझे बताइए'), { wordErrors: 0, words: 2, charErrors: 0, chars: 9 });
assert.strictEqual(containment('explain caching', 'please explain caching now'), 1);
assert.strictEqual(containment('', 'x'), 0);
assert.strictEqual(percentile([5, 1, 3, 2, 4], 50), 3);
assert.strictEqual(percentile([1, 2, 3, 4, 100], 95), 100);
assert.strictEqual(percentile([], 50), null);
console.log('all score cases passed');
