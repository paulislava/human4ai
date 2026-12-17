import * as setup from './setup-cli';

it('задаёт четыре формы для десяти вариантов и сохраняет прежние алиасы', () => {
  const config = setup.shortcutDefinitions();
  expect(Object.keys(config)).toHaveLength(15);
  expect(config.repeat).toEqual({ phrase: 'повтори вопрос', aliases: ['повтори мой вопрос'] });
  expect(config.queue).toEqual({ phrase: 'какие вопросы в очереди', aliases: ['очередь вопросов'] });
  const cardinal = ['один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять', 'десять'];
  const ordinal = ['первый', 'второй', 'третий', 'четвёртый', 'пятый', 'шестой', 'седьмой', 'восьмой', 'девятый', 'десятый'];
  for (let i = 0; i < 10; i++) {
    const { phrase, aliases } = config[`option${i + 1}`];
    expect([phrase, ...aliases]).toEqual(expect.arrayContaining([`ответ ${ordinal[i]}`, `вариант ${cardinal[i]}`, `ответ ${cardinal[i]}`, `вариант ${ordinal[i]}`]));
    if (i < 3) expect(aliases).toContain(`ответь агенту вариант ${cardinal[i]}`);
  }
});

it('сохраняет старую фразу пропуска и добавляет естественные команды', () => {
  expect(setup.shortcutDefinitions().skip).toEqual({ phrase: 'ответ позже', aliases: ['пропуск вопроса', 'пропусти вопрос'] });
});
