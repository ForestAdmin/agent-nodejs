import readline from 'readline';

export default async function askQuestion(question: string): Promise<boolean> {
  return new Promise(resolve => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    // Ctrl-C and Ctrl-D close the prompt without an answer
    rl.once('close', () => resolve(false));

    rl.question(`${question} (yes/no) `, answer => {
      resolve(['yes', 'y'].includes(answer.toLowerCase()));
      rl.close();
    });
  });
}
