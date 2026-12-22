declare module '*.css' {
  const styles: string
  export default styles
}

declare module '*.yml' {
  const messages: Record<string, string>
  export default messages
}
