const STEPS = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

/** The option that a key leads to in a group of `count`: arrows go round, Home and End jump; -1 for any other key. */
export const radioTarget = (key, index, count) => {
  if (key in STEPS) return (index + STEPS[key] + count) % count;
  return key === "Home" ? 0 : key === "End" ? count - 1 : -1;
};

/** `onKeyDown` of a radiogroup made of buttons: the key chooses and takes the focus along. Only the chosen one is a stop for Tab. */
export const moveInRadioGroup = (event) => {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const options = [...event.currentTarget.querySelectorAll('[role="radio"]')];
  const target = options[radioTarget(event.key, options.indexOf(event.target), options.length)];
  if (!target) return;
  event.preventDefault();
  target.click();
  target.focus();
};
